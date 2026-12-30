import { ForbiddenException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ChatSession } from '../auth/auth.types';
import { SessionService } from '../auth/session.service';
import { intEnv } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { RealtimeService } from '../realtime/realtime.service';
import { checkBrowserRequest, cookieValue, csrfToken, digest, openSealed, randomToken, seal } from './browser-binding';
import { OTP_AGE, WEB_MAX_AGE } from './web-config';
import { Grant, WebOidcService } from './web-oidc.service';

interface StoredGrant extends Grant {
  chatToken: string;
}

interface WebRow {
  session_id: string;
  account_id: string;
  presence_preference: 'online' | 'away' | 'invisible';
  sealed_tokens: string;
  valid_until: Date;
  expires_at: Date;
}

interface WebActor {
  chat: ChatSession;
  preference: WebRow['presence_preference'];
  csrfToken: string;
  expiresAt: Date;
  grant: StoredGrant;
}

@Injectable()
export class WebSessionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WebSessionService.name);
  private cleanup?: NodeJS.Timeout;

  constructor(
    private readonly db: DatabaseService,
    private readonly sessions: SessionService,
    private readonly oidc: WebOidcService,
    private readonly realtime: RealtimeService,
  ) {}

  onApplicationBootstrap() {
    const clean = () => void this.db.query(`DELETE FROM chat_web_sessions w WHERE expires_at <= now()
      OR EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id=w.session_id AND s.revoked_at IS NOT NULL)`)
      .catch(() => this.logger.warn('Web session cleanup deferred'));
    this.cleanup = setInterval(clean, 60_000);
    this.cleanup.unref();
    clean();
  }

  onModuleDestroy() {
    if (this.cleanup) clearInterval(this.cleanup);
  }

  private get cookieName() {
    return this.oidc.config.secure ? '__Host-chat_session' : 'chat_session';
  }

  async establish(grant: Grant, request: Request, response: Response): Promise<void> {
    const config = this.oidc.config;
    const cookie = randomToken();
    const hash = digest(cookie);
    const expiresAt = new Date(Math.min(
      Date.now() + WEB_MAX_AGE, grant.otpAt === null ? Infinity : (grant.otpAt + OTP_AGE) * 1000,
    ));
    const { session, token } = await this.sessions.exchange(grant.identity);
    const payload: StoredGrant = { ...grant, chatToken: token };
    try {
      await this.db.query(`
        INSERT INTO chat_web_sessions (cookie_hash, session_id, sealed_tokens, expires_at) VALUES ($1,$2,$3,$4)
      `, [hash, session.id, seal(config.key, hash + ':' + session.id, payload), expiresAt]);
    } catch (error) {
      await this.sessions.revoke(session.id, session.account.id);
      await this.oidc.revoke(grant.refresh);
      throw error;
    }
    const previous = cookieValue(request, this.cookieName);
    if (previous) await this.remove(digest(previous));
    response.cookie(this.cookieName, cookie, {
      httpOnly: true, secure: config.secure, sameSite: 'lax', path: '/', expires: expiresAt,
    });
  }

  private credentials(request: Request, bootstrap = false) {
    if (!process.env.CHAT_PUBLIC_URL || request.headers.authorization !== undefined) throw new UnauthorizedException();
    const cookie = cookieValue(request, this.cookieName);
    if (!cookie) throw new UnauthorizedException();
    const csrf = csrfToken(this.oidc.config.key, cookie);
    checkBrowserRequest(request, this.oidc.config.origin, csrf, bootstrap);
    return { hash: digest(cookie), csrf };
  }

  private async load(request: Request, bootstrap = false): Promise<WebActor> {
    const { hash, csrf } = this.credentials(request, bootstrap);
    const key = this.oidc.config.key;
    const state = await this.db.transaction(async tx => {
      // Concurrent tabs share one refresh token. Re-read under lock before rotating.
      const result = await tx.query<WebRow>(`
        SELECT w.*, s.account_id, a.presence_preference, LEAST(s.expires_at,s.source_expires_at) AS valid_until
        FROM chat_web_sessions w JOIN chat_sessions s ON s.id=w.session_id
        JOIN chat_accounts a ON a.account_id=s.account_id
        WHERE w.cookie_hash=$1 AND s.service_key='chat' AND w.expires_at>now() AND s.revoked_at IS NULL
        FOR UPDATE OF w, s
      `, [hash]);
      const row = result.rows[0];
      if (!row) throw new UnauthorizedException();
      const context = hash + ':' + row.session_id;
      let grant = openSealed<StoredGrant>(key, context, row.sealed_tokens);
      if (grant.identity.accountId !== row.account_id || grant.identity.serviceKey !== 'chat') throw new UnauthorizedException();
      if (row.valid_until.getTime() <= Date.now() + 5000) {
        const now = Date.now();
        if (grant.identity.expiresAt <= now + 5000) {
          if (grant.admin && (!grant.otpAt || (grant.otpAt + OTP_AGE) * 1000 <= now + 5000)) {
            if (grant.identity.expiresAt <= now) throw new UnauthorizedException();
          } else {
            const renewed = await this.oidc.refresh(grant);
            grant = { ...renewed, chatToken: grant.chatToken };
            await tx.query('UPDATE chat_web_sessions SET sealed_tokens=$2 WHERE cookie_hash=$1',
              [hash, seal(key, context, grant)]);
          }
        }
        const validUntil = new Date(Math.min(grant.identity.expiresAt, row.expires_at.getTime(),
          now + intEnv('CHAT_SESSION_TTL_SECONDS', 900) * 1000));
        await tx.query('UPDATE chat_sessions SET expires_at=$2, source_expires_at=$3 WHERE id=$1',
          [row.session_id, validUntil, new Date(grant.identity.expiresAt)]);
      }
      return { grant, expiresAt: row.expires_at, preference: row.presence_preference };
    });
    const chat = await this.sessions.requireToken(state.grant.chatToken);
    if (chat.serviceKey !== 'chat' || chat.account.id !== state.grant.identity.accountId) throw new UnauthorizedException();
    return { ...state, chat, csrfToken: csrf };
  }

  async requireChat(request: Request): Promise<ChatSession> {
    return (await this.load(request)).chat;
  }

  async requirePage(request: Request): Promise<void> {
    await this.load(request, true);
  }

  async me(request: Request) {
    const actor = await this.load(request, true);
    return {
      account: actor.chat.account, csrfToken: actor.csrfToken,
      presencePreference: actor.preference,
      isSuperAdmin: actor.grant.admin, expiresAt: actor.expiresAt.toISOString(),
    };
  }

  async requireAdmin(request: Request): Promise<string> {
    const actor = await this.load(request);
    if (!actor.grant.admin) throw new ForbiddenException();
    // An earlier grant alone must not authorize a demoted/disabled operator.
    await this.oidc.confirmAdmin(actor.grant);
    return actor.chat.account.id;
  }

  async logout(request: Request, response: Response) {
    const { hash } = this.credentials(request);
    await this.remove(hash);
    response.clearCookie(this.cookieName, {
      httpOnly: true, secure: this.oidc.config.secure, sameSite: 'lax', path: '/',
    });
    return { ok: true };
  }

  private async remove(hash: string) {
    const old = await this.db.transaction(async tx => {
      const result = await tx.query<WebRow>(
        'DELETE FROM chat_web_sessions WHERE cookie_hash=$1 RETURNING session_id, sealed_tokens', [hash],
      );
      const row = result.rows[0];
      if (row) await tx.query('UPDATE chat_sessions SET revoked_at=now() WHERE id=$1', [row.session_id]);
      return row;
    });
    if (!old) return;
    await this.realtime.closeSession(old.session_id);
    try {
      const stored = openSealed<StoredGrant>(this.oidc.config.key, hash + ':' + old.session_id, old.sealed_tokens);
      await this.oidc.revoke(stored.refresh);
    } catch {
      this.logger.warn('Cannot revoke previous OhAuth grant; local session removed');
    }
  }
}
