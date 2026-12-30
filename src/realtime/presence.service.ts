import { ForbiddenException, Injectable } from '@nestjs/common';
import { intEnv } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { ChatSession } from '../auth/auth.types';
import { SessionService } from '../auth/session.service';
import { allowsFeature } from '../common/chat-feature';
import { RedisService } from './redis.service';

export type PresencePreference = 'online' | 'away' | 'invisible';

interface ConnectionRecord {
  accountId: string;
  sessionId: string;
  serviceKey: string;
  connectionId: string;
}

export interface PresenceView {
  accountId: string;
  status: 'online' | 'away' | 'offline';
  services: string[];
}

@Injectable()
export class PresenceService {
  private readonly ttlSeconds = intEnv('PRESENCE_TTL_SECONDS', 75);

  constructor(
    private readonly redis: RedisService,
    private readonly db: DatabaseService,
    private readonly sessions: SessionService,
  ) {}

  async connect(session: ChatSession, connectionId: string): Promise<void> {
    const record: ConnectionRecord = {
      accountId: session.account.id,
      sessionId: session.id,
      serviceKey: session.serviceKey,
      connectionId,
    };
    await this.writeConnection(record);
  }

  async heartbeat(session: ChatSession, connectionId: string): Promise<void> {
    const raw = await this.redis.commandArgs(['GET', this.connectionKey(connectionId)]);
    if (typeof raw !== 'string') {
      throw new ForbiddenException('Presence connection is missing or expired');
    }
    const record = JSON.parse(raw) as ConnectionRecord;
    if (record.accountId !== session.account.id || record.sessionId !== session.id
      || record.serviceKey !== session.serviceKey || record.connectionId !== connectionId) {
      throw new ForbiddenException('Presence connection does not belong to this session');
    }
    await this.writeConnection(record);
  }

  async disconnect(accountId: string, connectionId: string): Promise<void> {
    await Promise.all([
      this.redis.commandArgs(['ZREM', this.accountConnectionsKey(accountId), connectionId]),
      this.redis.commandArgs(['DEL', this.connectionKey(connectionId)]),
    ]);
    await this.updateExpiryIndex(accountId);
  }

  async setPreference(accountId: string, preference: PresencePreference): Promise<void> {
    await this.db.query(
      `UPDATE chat_accounts SET presence_preference = $2, updated_at = now() WHERE account_id = $1`,
      [accountId, preference],
    );
  }

  async viewFor(accountId: string): Promise<PresenceView> {
    const row = await this.db.one<{ presence_preference: PresencePreference }>(
      'SELECT presence_preference FROM chat_accounts WHERE account_id = $1',
      [accountId],
    );
    if (!row || row.presence_preference === 'invisible') {
      return { accountId, status: 'offline', services: [] };
    }
    const services = await this.activeServices(accountId);
    if (services.length === 0) {
      return { accountId, status: 'offline', services: [] };
    }
    return { accountId, status: row.presence_preference, services };
  }

  async hasVisibleService(accountId: string, serviceKey: string): Promise<boolean> {
    const view = await this.viewFor(accountId);
    return view.status !== 'offline' && view.services.includes(serviceKey);
  }

  async listFriendViews(accountId: string): Promise<PresenceView[]> {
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
    return Promise.all(result.rows.map((row) => this.viewFor(row.account_id)));
  }

  heartbeatSeconds(): number {
    return intEnv('PRESENCE_HEARTBEAT_SECONDS', 25);
  }

  async reapExpiredAccounts(limit = 100): Promise<string[]> {
    const raw = await this.redis.commandArgs([
      'ZRANGEBYSCORE', this.expiryIndexKey(), '-inf', String(Date.now()), 'LIMIT', '0', String(limit),
    ]);
    const accountIds = Array.isArray(raw) ? raw.map(String) : [];
    for (const accountId of accountIds) {
      const key = this.accountConnectionsKey(accountId);
      await this.redis.commandArgs(['ZREMRANGEBYSCORE', key, '-inf', String(Date.now())]);
      await this.updateExpiryIndex(accountId);
    }
    return accountIds;
  }

  private async activeServices(accountId: string): Promise<string[]> {
    const now = Date.now();
    const key = this.accountConnectionsKey(accountId);
    await this.redis.commandArgs(['ZREMRANGEBYSCORE', key, '-inf', String(now)]);
    const connectionIds = await this.redis.commandArgs(['ZRANGE', key, '0', '-1']);
    if (!Array.isArray(connectionIds) || connectionIds.length === 0) {
      return [];
    }
    // A revoked connection can outlive its SSE stream in Redis until the TTL.
    const services = await Promise.all(connectionIds.map(async (id) => {
      const value = await this.redis.commandArgs(['GET', this.connectionKey(String(id))]);
      if (typeof value !== 'string') return;
      const record = JSON.parse(value) as ConnectionRecord;
      if (record.accountId !== accountId || record.connectionId !== id) return;
      const policy = await this.sessions.activePolicy(record.sessionId, accountId, record.serviceKey);
      if (allowsFeature(policy, 'presence')) return record.serviceKey;
    }));
    return [...new Set(services.filter((key): key is string => key !== undefined))].sort();
  }

  private async writeConnection(record: ConnectionRecord): Promise<void> {
    const expiresAt = Date.now() + this.ttlSeconds * 1000;
    await Promise.all([
      this.redis.commandArgs([
        'SET', this.connectionKey(record.connectionId), JSON.stringify(record), 'EX', String(this.ttlSeconds),
      ]),
      this.redis.commandArgs([
        'ZADD', this.accountConnectionsKey(record.accountId), String(expiresAt), record.connectionId,
      ]),
      this.redis.commandArgs(['EXPIRE', this.accountConnectionsKey(record.accountId), String(this.ttlSeconds * 2)]),
    ]);
    await this.updateExpiryIndex(record.accountId);
  }

  private async updateExpiryIndex(accountId: string): Promise<void> {
    const earliest = await this.redis.commandArgs([
      'ZRANGE', this.accountConnectionsKey(accountId), '0', '0', 'WITHSCORES',
    ]);
    if (Array.isArray(earliest) && earliest.length >= 2) {
      await this.redis.commandArgs(['ZADD', this.expiryIndexKey(), String(earliest[1]), accountId]);
      return;
    }
    await this.redis.commandArgs(['ZREM', this.expiryIndexKey(), accountId]);
  }

  private connectionKey(connectionId: string): string {
    return this.redis.key(`presence:connection:${connectionId}`);
  }

  private accountConnectionsKey(accountId: string): string {
    return this.redis.key(`presence:account:${accountId}`);
  }

  private expiryIndexKey(): string {
    return this.redis.key('presence:expiries');
  }
}
