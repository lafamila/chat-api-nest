import { Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { intEnv } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { ChatSession, SourceIdentity } from './auth.types';

interface SessionRow {
  id: string;
  account_id: string;
  login_id: string | null;
  name: string;
  service_key: string;
  expires_at: Date | string;
}

@Injectable()
export class SessionService {
  constructor(private readonly db: DatabaseService) {}

  async exchange(identity: SourceIdentity): Promise<{ token: string; session: ChatSession }> {
    const token = randomBytes(48).toString('base64url');
    const expiresAt = Math.min(
      identity.expiresAt,
      Date.now() + intEnv('CHAT_SESSION_TTL_SECONDS', 900) * 1000,
    );
    if (expiresAt <= Date.now()) {
      throw new UnauthorizedException('Source token has expired');
    }
    const row = await this.db.transaction(async (client) => {
      await client.query(
        `INSERT INTO chat_accounts (account_id, login_id, name)
         VALUES ($1, $2, $3)
         ON CONFLICT (account_id) DO UPDATE
           SET login_id = EXCLUDED.login_id, name = EXCLUDED.name, updated_at = now()`,
        [identity.accountId, identity.loginId, identity.name],
      );
      const result = await client.query<SessionRow>(
        `INSERT INTO chat_sessions (token_hash, account_id, service_key, source_expires_at, expires_at)
         VALUES ($1, $2, $3, $4, $4)
         RETURNING id, account_id, $5::text AS login_id, $6::text AS name, service_key, expires_at`,
        [this.hashToken(token), identity.accountId, identity.serviceKey, new Date(expiresAt), identity.loginId, identity.name],
      );
      return result.rows[0];
    });
    return { token, session: this.mapRow(row) };
  }

  async requireToken(token: string | undefined): Promise<ChatSession> {
    if (!token || token.length > 256) {
      throw this.unauthorized();
    }
    const row = await this.db.one<SessionRow>(
      `UPDATE chat_sessions s
       SET last_seen_at = now()
       FROM chat_accounts a
       WHERE s.token_hash = $1
         AND s.account_id = a.account_id
         AND s.revoked_at IS NULL
         AND s.expires_at > now()
         AND s.source_expires_at > now()
       RETURNING s.id, s.account_id, a.login_id, a.name, s.service_key, s.expires_at`,
      [this.hashToken(token)],
    );
    if (!row) {
      throw this.unauthorized();
    }
    return this.mapRow(row);
  }

  async revoke(sessionId: string, accountId: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE chat_sessions SET revoked_at = now()
       WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL
         AND expires_at > now() AND source_expires_at > now()`,
      [sessionId, accountId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async isActive(sessionId: string, accountId: string): Promise<boolean> {
    const row = await this.db.one<{ active: boolean }>(
      `SELECT EXISTS(
         SELECT 1 FROM chat_sessions
         WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL
           AND expires_at > now() AND source_expires_at > now()
       ) AS active`,
      [sessionId, accountId],
    );
    return row?.active === true;
  }

  private mapRow(row: SessionRow): ChatSession {
    return {
      id: row.id,
      account: { id: row.account_id, loginId: row.login_id, name: row.name },
      serviceKey: row.service_key,
      expiresAt: new Date(row.expires_at).getTime(),
    };
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private unauthorized(): UnauthorizedException {
    return new UnauthorizedException({ code: 'CHAT_SESSION_INVALID', message: 'Chat session is invalid or expired' });
  }
}
