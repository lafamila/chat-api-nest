import {
  ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, ServiceUnavailableException,
} from '@nestjs/common';
import { env } from '../config/env';
import { DatabaseService, Queryable } from '../database/database.service';
import { RealtimeService } from '../realtime/realtime.service';
import { fetchCatalog, ServiceEvent, ServiceMetadata } from './catalog';
import { builtinPolicy, ChatPolicy, dependentFlags, featureKeys, parsePolicyEdit } from './policy.service';

interface PolicyRow extends ChatPolicy {
  auth_id: string | null;
  service_key: string;
  name: string;
  category: string;
  status: ServiceMetadata['status'];
  revision: number;
  updated_at: Date;
}

const off = dependentFlags({ ...builtinPolicy, enabled: false });
const changed = (a: ChatPolicy, b: ChatPolicy) => featureKeys.some(key => a[key] !== b[key]);

@Injectable()
export class ServiceControlService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ServiceControlService.name);

  constructor(private readonly db: DatabaseService, private readonly realtime: RealtimeService) {}

  async onApplicationBootstrap() {
    if (!env('CHAT_PUBLIC_URL', '')) return;
    try {
      await this.sync();
    } catch {
      // Keep the last committed snapshot. A new site without an import denies all external services.
      this.logger.warn('OhAuth service sync unavailable; retaining last saved Chat settings');
    }
  }

  async snapshot(stale = false) {
    const rows = await this.db.query<PolicyRow>(
      'SELECT * FROM chat_service_policies WHERE auth_id IS NOT NULL ORDER BY service_key',
    );
    const state = await this.db.one<{ synced_at: Date | null }>('SELECT synced_at FROM chat_catalog_state');
    return {
      services: rows.rows.map(row => ({
        id: row.auth_id, serviceKey: row.service_key, name: row.name, category: row.category, status: row.status,
        ...dependentFlags(row), revision: row.revision, updatedAt: row.updated_at, builtin: row.service_key === 'chat',
      })),
      syncedAt: state?.synced_at ?? null, stale,
    };
  }

  async audit(limit: number) {
    const result = await this.db.query(`
      SELECT id::text, actor_id AS "actorId", service_key AS "serviceKey", before_flags AS "before",
             after_flags AS "after", created_at AS "createdAt"
      FROM chat_policy_changes ORDER BY id DESC LIMIT $1
    `, [limit]);
    return { items: result.rows };
  }

  async receive(event: ServiceEvent) {
    try {
      await this.sync(event.id);
    } catch (error) {
      // A verified withdrawal can only reduce access. Never enable or replace a service from a notification.
      if (error instanceof ServiceUnavailableException && event.data.serviceKey !== 'chat' &&
          ['service.disabled', 'service.archived'].includes(event.type)) {
        const close = await this.db.transaction(async tx => {
          const latest = await tx.query<{ synced_at: Date | null }>(
            'SELECT synced_at FROM chat_catalog_state WHERE singleton FOR UPDATE',
          );
          const syncedAt = latest.rows[0]?.synced_at;
          if (syncedAt && syncedAt.getTime() > Date.parse(event.occurredAt)) return [];
          const result = await tx.query<PolicyRow>(`
            SELECT * FROM chat_service_policies
            WHERE auth_id=$1 AND service_key=$2 AND enabled FOR UPDATE
          `, [event.data.serviceId, event.data.serviceKey]);
          const row = result.rows[0];
          if (!row) return [];
          await tx.query(`
            UPDATE chat_service_policies SET enabled=false, friends=false, messages=false, presence=false,
              extensions=false, revision=revision+1, updated_at=now() WHERE auth_id=$1
          `, [row.auth_id]);
          return this.recordChange(tx, row, off, null);
        });
        await this.closeStreams(close);
      }
      // The failed snapshot transaction did not retain a receipt: OhAuth must retry.
      throw error;
    }
  }

  async sync(eventId?: string): Promise<void> {
    const close = await this.db.transaction(async tx => {
      // Serialize snapshots before reading OhAuth so a slow/older response cannot roll back a newer one.
      await tx.query('SELECT singleton FROM chat_catalog_state WHERE singleton FOR UPDATE');
      if (eventId) {
        const claim = await tx.query(
          'INSERT INTO chat_catalog_receipts(event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id', [eventId],
        );
        if (!claim.rowCount) return [];
      }
      const services = await fetchCatalog();
      const old = await tx.query<PolicyRow>('SELECT * FROM chat_service_policies ORDER BY service_key FOR UPDATE');
      const local = new Map(old.rows.map(row => [row.service_key, row]));
      const incoming = new Map(services.map(item => [item.serviceKey, item]));
      const sessionIds: string[] = [];
      for (const row of old.rows) {
        const registered = incoming.get(row.service_key);
        if (registered && (!row.auth_id || registered.id === row.auth_id)) continue;
        // An identity change is a new service, never inherit a recycled key's grants.
        sessionIds.push(...await this.recordChange(tx, row, off, null, true));
        await tx.query('DELETE FROM chat_service_policies WHERE service_key = $1', [row.service_key]);
        local.delete(row.service_key);
      }
      for (const item of services) {
        const row = local.get(item.serviceKey);
        const flags = item.status !== 'active' ? off : item.serviceKey === 'chat' ? builtinPolicy : row ?? off;
        if (row && item.id === row.auth_id && row.status === item.status && row.name === item.name &&
            row.category === item.category && !changed(row, flags)) continue;
        if (row && changed(row, flags)) sessionIds.push(...await this.recordChange(tx, row, flags, null));
        await tx.query(`
          INSERT INTO chat_service_policies
            (service_key,auth_id,name,category,status,enabled,friends,messages,presence,extensions)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
          ON CONFLICT (service_key) DO UPDATE SET
            auth_id=EXCLUDED.auth_id, name=EXCLUDED.name, category=EXCLUDED.category, status=EXCLUDED.status,
            enabled=EXCLUDED.enabled, friends=EXCLUDED.friends, messages=EXCLUDED.messages,
            presence=EXCLUDED.presence, extensions=EXCLUDED.extensions, updated_at=now(),
            revision=chat_service_policies.revision+1
        `, [item.serviceKey, item.id, item.name, item.category, item.status, ...featureKeys.map(k => flags[k])]);
      }
      await tx.query('UPDATE chat_catalog_state SET synced_at=clock_timestamp() WHERE singleton');
      await tx.query("DELETE FROM chat_catalog_receipts WHERE received_at < now() - interval '1 day'");
      return sessionIds;
    });
    await this.closeStreams(close);
  }

  async update(id: string, body: unknown, actorId: string): Promise<void> {
    const { revision, flags } = parsePolicyEdit(body);
    // Re-check live registry state before granting access, even if an event is delayed.
    if (flags.enabled) await this.sync();
    const sessions = await this.db.transaction(async tx => {
      const result = await tx.query<PolicyRow>(
        'SELECT * FROM chat_service_policies WHERE auth_id=$1 FOR UPDATE', [id],
      );
      const row = result.rows[0];
      if (!row) throw new NotFoundException('등록된 서비스가 없습니다.');
      if (row.service_key === 'chat' || row.status !== 'active') {
        throw new ForbiddenException('변경할 수 없는 서비스입니다.');
      }
      if (row.revision !== revision) throw new ConflictException('서비스 설정이 변경되었습니다. 새로고침해 주세요.');
      if (!changed(row, flags)) return [];
      await tx.query(`
        UPDATE chat_service_policies
        SET enabled=$2, friends=$3, messages=$4, presence=$5, extensions=$6,
            revision=revision+1, updated_at=now() WHERE auth_id=$1
      `, [id, ...featureKeys.map(k => flags[k])]);
      return this.recordChange(tx, row, flags, actorId);
    });
    await this.closeStreams(sessions);
  }

  private async recordChange(db: Queryable, previous: PolicyRow, flags: ChatPolicy, actor: string | null, removed = false) {
    await db.query(`
      INSERT INTO chat_policy_changes (actor_id, service_key, before_flags, after_flags)
      VALUES ($1, $2, $3, $4)
    `, [actor, previous.service_key, dependentFlags(previous), dependentFlags(flags)]);
    const active = 'service_key=$1 AND revoked_at IS NULL AND expires_at > now()';
    const sql = removed || !flags.enabled
      ? `UPDATE chat_sessions SET revoked_at=now() WHERE ${active} RETURNING id`
      : `SELECT id FROM chat_sessions WHERE ${active}`;
    const sessions = await db.query<{id: string}>(sql, [previous.service_key]);
    return sessions.rows.map(row => row.id);
  }

  private async closeStreams(ids: string[]) {
    // Publish only after commit. Heartbeat/revalidation is the fallback on Redis interruption.
    for (let i = 0; i < ids.length; i += 32) {
      await Promise.all(ids.slice(i, i + 32).map(id => this.realtime.closeSession(id)));
    }
  }
}
