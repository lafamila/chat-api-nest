import { Injectable, Logger, MessageEvent, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { concatMap, filter, merge, Observable, Subject, takeUntil, timer } from 'rxjs';
import { ChatSession } from '../auth/auth.types';
import { SessionService } from '../auth/session.service';
import { allowsFeature, ChatFeature } from '../common/chat-feature';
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

const eventRules = new Map<string, { feature: ChatFeature; audience?: RealtimeAudiencePolicy['kind'] }>([
  ['friend-request.created', { feature: 'friends', audience: 'notBlocked' }],
  ['friend-request.accepted', { feature: 'friends', audience: 'relationship' }],
  ['friend-request.rejected', { feature: 'friends', audience: 'notBlocked' }],
  ['friend-request.cancelled', { feature: 'friends', audience: 'notBlocked' }],
  ['friend.removed', { feature: 'friends' }],
  ['relationship.blocked', { feature: 'friends' }],
  ['message.created', { feature: 'messages', audience: 'relationship' }],
  ['conversation.read', { feature: 'messages', audience: 'relationship' }],
  ['presence.changed', { feature: 'presence', audience: 'relationshipPresence' }],
  ['extension.event', { feature: 'extensions', audience: 'visibleSameService' }],
]);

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
      let ready = false;
      let visibleConnection = false;
      let heartbeatInFlight = false;
      const invalidated = new Subject<void>();
      const epoch = this.redis.realtimeEpoch();
      const accountStream = this.retainAccountStream(session.account.id);
      const serviceStream = this.retainServiceStream(session.account.id, session.serviceKey);
      const sessionClosure = this.retainSessionClosure(session.id);
      const close = merge(
        timer(Math.max(0, session.expiresAt - Date.now())),
        sessionClosure.observable,
        invalidated,
        this.redis.interruptions().pipe(filter((generation) => generation > epoch.disconnected)),
      );
      const currentPolicy = async () => {
        try {
          const policy = await this.sessions.activePolicy(session.id, session.account.id, session.serviceKey);
          if (policy?.enabled && session.expiresAt > Date.now()) return policy;
        } catch (error) {
          this.logger.warn(`Realtime session validation failed: ${String(error)}`);
        }
        invalidated.next();
        return null;
      };
      const disconnect = async () => {
        await this.presence.disconnect(session.account.id, connectionId);
        await this.publishPresence(session.account.id);
      };
      const refresh = async () => {
        if (heartbeatInFlight || disposed) return;
        heartbeatInFlight = true;
        try {
          const policy = await currentPolicy();
          if (!policy || disposed) return;
          const track = allowsFeature(policy, 'presence');
          const changed = track !== visibleConnection;
          let reconnect = false;
          if (track && visibleConnection) {
            try {
              await this.presence.heartbeat(session, connectionId);
            } catch {
              reconnect = true;
            }
          }
          if (track && (changed || reconnect) && !disposed) {
            await this.presence.connect(session, connectionId);
          }
          if (disposed) {
            // A late heartbeat may have recreated the record after teardown.
            if (track) await disconnect();
            return;
          }
          visibleConnection = track;
          if (changed && !track) await disconnect();
          if (!ready || changed) {
            ready = true;
            subscriber.next(this.event('ready', {
              ...(track ? { connectionId, heartbeatIntervalSeconds: this.presence.heartbeatSeconds() } : {}),
              expiresAt: new Date(session.expiresAt).toISOString(),
              realtimeEpoch: this.redis.realtimeEpoch(),
            }));
          } else {
            subscriber.next(this.event('heartbeat', { at: new Date().toISOString() }));
          }
          if (track && (changed || reconnect)) await this.publishPresence(session.account.id);
        } catch (error) {
          subscriber.error(error);
        } finally {
          heartbeatInFlight = false;
        }
      };

      // Redis fans out to accounts, but each of their services may have a
      // different policy. Recheck at delivery even if a close notice was lost.
      const subscription = merge(accountStream.observable, serviceStream.observable)
        .pipe(
          filter(() => ready),
          concatMap(async event => {
            const feature = eventRules.get(event.type ?? '')?.feature;
            return feature && allowsFeature(await currentPolicy(), feature) ? event : null;
          }),
          filter(event => event !== null),
          takeUntil(close),
        )
        .subscribe(subscriber);
      const refreshTimer = setInterval(refresh, this.presence.heartbeatSeconds() * 1000);
      refreshTimer.unref?.();

      // A controller readiness check can precede the actual SSE subscription.
      if (!this.redis.isSubscriberReady() || this.redis.realtimeEpoch().disconnected !== epoch.disconnected) {
        invalidated.next();
      } else {
        void refresh();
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
        invalidated.complete();
        if (visibleConnection) {
          void disconnect()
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
    if (envelope.type === 'session.revoked' && envelope.sessionId) {
      this.sessionClosures.get(envelope.sessionId)?.next();
      return;
    }
    const rule = eventRules.get(envelope.type);
    const policy = envelope.policy;
    if (!rule || rule.audience !== policy?.kind || (rule.audience && !policy?.actorAccountId)) return;
    if (policy?.kind === 'visibleSameService') {
      const data = envelope.data as { serviceKey?: string; senderAccountId?: string } | null;
      if (!policy.serviceKey || envelope.targetServiceKey !== policy.serviceKey
        || data?.serviceKey !== policy.serviceKey || data.senderAccountId !== policy.actorAccountId) return;
    } else if (envelope.targetServiceKey !== undefined) {
      return;
    }
    await Promise.all((envelope.accountIds ?? []).map(async (accountId) => {
      const stream = envelope.targetServiceKey
        ? this.serviceStreams.get(this.serviceStreamKey(accountId, envelope.targetServiceKey))
        : this.accountStreams.get(accountId);
      if (!stream || !await this.isAudienceAllowed(accountId, policy)) return;
      const data = policy?.kind === 'relationshipPresence'
        ? await this.presence.viewFor(policy.actorAccountId)
        : envelope.data;
      stream.next(this.event(envelope.type, data, envelope.occurredAt));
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
