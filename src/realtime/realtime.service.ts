import { Injectable, Logger, MessageEvent, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { filter, interval, map, merge, Observable, Subject, takeUntil, timer } from 'rxjs';
import { ChatSession } from '../auth/auth.types';
import { SessionService } from '../auth/session.service';
import { DatabaseService } from '../database/database.service';
import { PresenceService } from './presence.service';
import { RedisService } from './redis.service';

interface RealtimeEnvelope {
  accountIds?: string[];
  sessionId?: string;
  type: string;
  occurredAt: string;
  data: unknown;
  policy?: RealtimeAudiencePolicy;
  targetServiceKey?: string;
}

export type RealtimeAudiencePolicy =
  | { kind: 'notBlocked'; actorAccountId: string }
  | { kind: 'relationship'; actorAccountId: string }
  | { kind: 'relationshipPresence'; actorAccountId: string }
  | { kind: 'visibleSameService'; actorAccountId: string; serviceKey: string };

@Injectable()
export class RealtimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeService.name);
  private readonly accountStreams = new Map<string, Subject<MessageEvent>>();
  private readonly accountStreamRefs = new Map<string, number>();
  private readonly serviceStreams = new Map<string, Subject<MessageEvent>>();
  private readonly serviceStreamRefs = new Map<string, number>();
  private readonly sessionClosures = new Map<string, Subject<void>>();
  private readonly sessionClosureRefs = new Map<string, number>();
  private readonly channel = 'realtime';

  constructor(
    private readonly redis: RedisService,
    private readonly presence: PresenceService,
    private readonly db: DatabaseService,
    private readonly sessions: SessionService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.redis.subscribe(this.channel, (payload) => this.receive(payload));
  }

  async onModuleDestroy(): Promise<void> {
    await this.redis.unsubscribe(this.channel);
  }

  stream(session: ChatSession): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      const connectionId = randomUUID();
      let disposed = false;
      let connected = false;
      let heartbeatInFlight = false;
      const heartbeatFailure = new Subject<void>();
      const epoch = this.redis.realtimeEpoch();
      const accountStream = this.retainAccountStream(session.account.id);
      const serviceStream = this.retainServiceStream(session.account.id, session.serviceKey);
      const sessionClosure = this.retainSessionClosure(session.id);
      const close = merge(
        timer(Math.max(0, session.expiresAt - Date.now())),
        sessionClosure.observable,
        heartbeatFailure,
        this.redis.interruptions().pipe(filter((generation) => generation > epoch.disconnected)),
      );
      void this.presence.connect(session, connectionId).then(() => {
        if (disposed) {
          return this.presence.disconnect(session.account.id, connectionId);
        }
        connected = true;
        subscriber.next(this.event('ready', {
          connectionId,
          heartbeatIntervalSeconds: this.presence.heartbeatSeconds(),
          expiresAt: new Date(session.expiresAt).toISOString(),
          realtimeEpoch: this.redis.realtimeEpoch(),
        }));
        return this.publishPresence(session.account.id);
      }).catch((error) => subscriber.error(error));

      const refreshTimer = setInterval(() => {
        if (heartbeatInFlight || disposed || !connected) {
          return;
        }
        heartbeatInFlight = true;
        void this.refreshOrClose(session, connectionId)
          .then((healthy) => {
            if (disposed) {
              return this.presence.disconnect(session.account.id, connectionId)
                .then(() => this.publishPresence(session.account.id))
                .catch((error) => this.logger.warn(`Late heartbeat cleanup failed: ${String(error)}`));
            }
            if (!healthy) heartbeatFailure.next();
          })
          .finally(() => {
            heartbeatInFlight = false;
          });
      }, this.presence.heartbeatSeconds() * 1000);
      refreshTimer.unref?.();

      const keepalive = interval(this.presence.heartbeatSeconds() * 1000).pipe(
        map(() => this.event('heartbeat', { at: new Date().toISOString() })),
      );
      const subscription = merge(accountStream.observable, serviceStream.observable, keepalive)
        .pipe(takeUntil(close))
        .subscribe(subscriber);

      // A controller readiness check can precede the actual SSE subscription.
      if (!this.redis.isSubscriberReady() || this.redis.realtimeEpoch().disconnected !== epoch.disconnected) {
        heartbeatFailure.next();
      }

      return () => {
        if (disposed) {
          return;
        }
        disposed = true;
        clearInterval(refreshTimer);
        subscription.unsubscribe();
        accountStream.release();
        serviceStream.release();
        sessionClosure.release();
        heartbeatFailure.complete();
        if (connected) {
          void this.presence.disconnect(session.account.id, connectionId)
            .then(() => this.publishPresence(session.account.id))
            .catch((error) => {
              this.logger.warn(`Presence teardown skipped: ${error instanceof Error ? error.message : String(error)}`);
            });
        }
      };
    });
  }

  isReady(): boolean {
    return this.redis.isSubscriberReady();
  }

  async publishToAccounts(
    accountIds: string[],
    type: string,
    data: unknown,
    policy?: RealtimeAudiencePolicy,
  ): Promise<boolean> {
    const unique = [...new Set(accountIds.filter(Boolean))];
    if (unique.length === 0) {
      return true;
    }
    try {
      await this.redis.publish(this.channel, {
        accountIds: unique,
        type,
        occurredAt: new Date().toISOString(),
        data,
        policy,
        targetServiceKey: policy?.kind === 'visibleSameService' ? policy.serviceKey : undefined,
      } satisfies RealtimeEnvelope);
      return true;
    } catch (error) {
      this.logger.warn(`Realtime publish failed for ${type}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    this.sessionClosures.get(sessionId)?.next();
    try {
      await this.redis.publish(this.channel, {
        sessionId,
        type: 'session.revoked',
        occurredAt: new Date().toISOString(),
        data: {},
      } satisfies RealtimeEnvelope);
    } catch (error) {
      this.logger.warn(`Session close publish failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async publishPresence(accountId: string): Promise<void> {
    const result = await this.redisPresenceRecipients(accountId);
    if (result.length === 0) {
      return;
    }
    const view = await this.presence.viewFor(accountId);
    await this.publishToAccounts(result, 'presence.changed', view, {
      kind: 'relationshipPresence',
      actorAccountId: accountId,
    });
  }

  private async redisPresenceRecipients(accountId: string): Promise<string[]> {
    // The database query is intentionally performed at publish time so a block
    // or friendship removal cannot leave a stale realtime audience.
    const result = await this.db.query<{ account_id: string }>(
      `SELECT CASE WHEN f.account_low = $1 THEN f.account_high ELSE f.account_low END AS account_id
       FROM friendships f
       WHERE (f.account_low = $1 OR f.account_high = $1)
         AND NOT EXISTS (
           SELECT 1 FROM account_blocks b
           WHERE (b.blocker_account_id = $1 AND b.blocked_account_id = CASE WHEN f.account_low = $1 THEN f.account_high ELSE f.account_low END)
              OR (b.blocked_account_id = $1 AND b.blocker_account_id = CASE WHEN f.account_low = $1 THEN f.account_high ELSE f.account_low END)
         )`,
      [accountId],
    );
    return result.rows.map((row) => row.account_id);
  }

  private async refreshOrClose(session: ChatSession, connectionId: string): Promise<boolean> {
    try {
      if (!await this.sessions.isActive(session.id, session.account.id)) {
        return false;
      }
      try {
        await this.presence.heartbeat(session, connectionId);
      } catch {
        await this.presence.connect(session, connectionId);
        await this.publishPresence(session.account.id);
      }
      return true;
    } catch (error) {
      this.logger.warn(`Presence/session validation failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private receive(payload: string): void {
    let envelope: RealtimeEnvelope;
    try {
      envelope = JSON.parse(payload) as RealtimeEnvelope;
    } catch {
      return;
    }
    void this.dispatch(envelope).catch((error) => {
      this.logger.warn(`Realtime receive failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private async dispatch(envelope: RealtimeEnvelope): Promise<void> {
    if (envelope.sessionId) {
      this.sessionClosures.get(envelope.sessionId)?.next();
      return;
    }
    await Promise.all((envelope.accountIds ?? []).map(async (accountId) => {
      if (await this.isAudienceAllowed(accountId, envelope.policy)) {
        const data = envelope.policy?.kind === 'relationshipPresence'
          ? await this.presence.viewFor(envelope.policy.actorAccountId)
          : envelope.data;
        const event = this.event(envelope.type, data, envelope.occurredAt);
        if (envelope.targetServiceKey) {
          this.serviceStreams.get(this.serviceStreamKey(accountId, envelope.targetServiceKey))?.next(event);
        } else {
          this.accountStreams.get(accountId)?.next(event);
        }
      }
    }));
  }

  private async isAudienceAllowed(accountId: string, policy?: RealtimeAudiencePolicy): Promise<boolean> {
    if (!policy || accountId === policy.actorAccountId) {
      return true;
    }
    if (policy.kind === 'notBlocked') {
      const blocked = await this.db.query(
        `SELECT 1 FROM account_blocks
         WHERE (blocker_account_id = $1 AND blocked_account_id = $2)
            OR (blocker_account_id = $2 AND blocked_account_id = $1)`,
        [accountId, policy.actorAccountId],
      );
      return (blocked.rowCount ?? 0) === 0;
    }
    const relationship = await this.db.query(
      `SELECT 1 FROM friendships f
       WHERE f.account_low = LEAST($1, $2) AND f.account_high = GREATEST($1, $2)
         AND NOT EXISTS (
           SELECT 1 FROM account_blocks b
           WHERE (b.blocker_account_id = $1 AND b.blocked_account_id = $2)
              OR (b.blocker_account_id = $2 AND b.blocked_account_id = $1)
         )`,
      [accountId, policy.actorAccountId],
    );
    if ((relationship.rowCount ?? 0) === 0) {
      return false;
    }
    if (policy.kind === 'visibleSameService') {
      const [actorVisible, recipientVisible] = await Promise.all([
        this.presence.hasVisibleService(policy.actorAccountId, policy.serviceKey),
        this.presence.hasVisibleService(accountId, policy.serviceKey),
      ]);
      return actorVisible && recipientVisible;
    }
    return true;
  }

  private event(type: string, data: unknown, occurredAt = new Date().toISOString()): MessageEvent {
    return { type, data: { type, occurredAt, data } };
  }

  private retainAccountStream(accountId: string): { observable: Observable<MessageEvent>; release: () => void } {
    let subject = this.accountStreams.get(accountId);
    if (!subject) {
      subject = new Subject<MessageEvent>();
      this.accountStreams.set(accountId, subject);
    }
    this.accountStreamRefs.set(accountId, (this.accountStreamRefs.get(accountId) ?? 0) + 1);
    return {
      observable: subject.asObservable(),
      release: () => {
        const next = (this.accountStreamRefs.get(accountId) ?? 1) - 1;
        if (next <= 0) {
          this.accountStreamRefs.delete(accountId);
          this.accountStreams.delete(accountId);
        } else {
          this.accountStreamRefs.set(accountId, next);
        }
      },
    };
  }

  private retainServiceStream(accountId: string, serviceKey: string): { observable: Observable<MessageEvent>; release: () => void } {
    const key = this.serviceStreamKey(accountId, serviceKey);
    let subject = this.serviceStreams.get(key);
    if (!subject) {
      subject = new Subject<MessageEvent>();
      this.serviceStreams.set(key, subject);
    }
    this.serviceStreamRefs.set(key, (this.serviceStreamRefs.get(key) ?? 0) + 1);
    return {
      observable: subject.asObservable(),
      release: () => {
        const next = (this.serviceStreamRefs.get(key) ?? 1) - 1;
        if (next <= 0) {
          this.serviceStreamRefs.delete(key);
          this.serviceStreams.delete(key);
        } else {
          this.serviceStreamRefs.set(key, next);
        }
      },
    };
  }

  private serviceStreamKey(accountId: string, serviceKey: string): string {
    return `${accountId}\u0000${serviceKey}`;
  }

  private retainSessionClosure(sessionId: string): { observable: Observable<void>; release: () => void } {
    let subject = this.sessionClosures.get(sessionId);
    if (!subject) {
      subject = new Subject<void>();
      this.sessionClosures.set(sessionId, subject);
    }
    this.sessionClosureRefs.set(sessionId, (this.sessionClosureRefs.get(sessionId) ?? 0) + 1);
    return {
      observable: subject.asObservable(),
      release: () => {
        const next = (this.sessionClosureRefs.get(sessionId) ?? 1) - 1;
        if (next <= 0) {
          this.sessionClosureRefs.delete(sessionId);
          this.sessionClosures.delete(sessionId);
        } else {
          this.sessionClosureRefs.set(sessionId, next);
        }
      },
    };
  }
}
