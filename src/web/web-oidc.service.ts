import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createRemoteJWKSet, JWTPayload, jwtVerify, JWTVerifyGetKey } from 'jose';
import type { Request, Response } from 'express';
import { LOCAL_LOGIN_ID_CLAIM, SERVICE_CLAIM, SourceIdentity } from '../auth/auth.types';
import { intEnv } from '../config/env';
import { RedisService } from '../realtime/redis.service';
import { cookieValue, digest, openSealed, randomToken, seal } from './browser-binding';
import { ADMIN_CLAIM, LOGIN_AGE, OTP_AGE, OTP_CLAIM, webConfig, WebConfig } from './web-config';

export interface Grant {
  identity: SourceIdentity;
  access: string;
  refresh: string;
  admin: boolean;
  otpAt: number | null;
}

interface Challenge {
  verifier: string;
  nonce: string;
}

function invalidLogin() {
  return new UnauthorizedException('OhAuth 로그인을 다시 진행해 주세요.');
}

function authUnavailable() {
  return new ServiceUnavailableException('OhAuth에 연결할 수 없습니다.');
}

export function verifiedIdentity(claims: JWTPayload, nowSeconds: number): Pick<Grant, 'identity' | 'admin' | 'otpAt'> {
  const service = claims[SERVICE_CLAIM] as {key?: unknown; permission?: unknown} | undefined;
  const loginId = claims[LOCAL_LOGIN_ID_CLAIM];
  const admin = claims[ADMIN_CLAIM];
  if (claims.aud !== 'service:chat' || service?.key !== 'chat' ||
      typeof service.permission !== 'string' || !service.permission ||
      typeof claims.sub !== 'string' || !claims.sub || typeof claims.name !== 'string' || !claims.name.trim() ||
      !(loginId === null || (typeof loginId === 'string' && loginId.trim())) ||
      typeof admin !== 'boolean' || !Number.isSafeInteger(claims.exp) || claims.exp! <= nowSeconds) {
    throw invalidLogin();
  }
  // Neither the service role nor auth_time is proof of account-level authority or OTP.
  const proof = claims[OTP_CLAIM];
  let otpAt: number | null = null;
  if (admin) {
    if (typeof proof !== 'number' || !Number.isSafeInteger(proof) || proof > nowSeconds || nowSeconds - proof >= OTP_AGE) {
      throw invalidLogin();
    }
    otpAt = proof;
  }
  return {
    identity: {
      accountId: claims.sub, loginId, name: claims.name, serviceKey: 'chat',
      permission: service.permission,
      expiresAt: Math.min(claims.exp!, otpAt === null ? Infinity : otpAt + OTP_AGE) * 1000,
    },
    admin, otpAt,
  };
}

@Injectable()
export class WebOidcService {
  private readonly settings = webConfig();
  private jwks?: JWTVerifyGetKey;

  constructor(private readonly redis: RedisService) {}

  get config(): WebConfig {
    if (!this.settings) throw new ServiceUnavailableException('Chat 웹 로그인이 설정되지 않았습니다.');
    return this.settings;
  }

  private loginCookie(state: string) {
    return (this.config.secure ? '__Host-' : '') + 'chat_login_' + digest(state).slice(0, 24);
  }

  private loginKey(state: string, binding: string) {
    return this.redis.key('web:login:' + digest(state + '.' + binding));
  }

  async start(response: Response, switchAccount: boolean) {
    const config = this.config;
    const state = randomToken();
    const binding = randomToken();
    const challenge = { verifier: randomToken(), nonce: randomToken() };
    const key = this.loginKey(state, binding);
    await this.redis.commandArgs(['SET', key, seal(config.key, key, challenge), 'EX', String(LOGIN_AGE)]);
    response.cookie(this.loginCookie(state), binding, {
      secure: config.secure, httpOnly: true, sameSite: 'lax', path: '/', maxAge: LOGIN_AGE * 1000,
    });
    const target = new URL('/oauth/authorize', config.issuer);
    target.search = new URLSearchParams({
      client_id: config.clientId, redirect_uri: config.redirect, response_type: 'code',
      scope: 'openid profile email service.permission', state, nonce: challenge.nonce,
      code_challenge: digest(challenge.verifier), code_challenge_method: 'S256',
      ...(switchAccount ? { prompt: 'select_account' } : {}),
    }).toString();
    return response.redirect(302, target.toString());
  }

  async callback(request: Request, response: Response): Promise<Grant> {
    const { state, code, error } = request.query;
    if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw invalidLogin();
    const cookie = this.loginCookie(state);
    const binding = cookieValue(request, cookie);
    if (!binding) throw invalidLogin();
    const key = this.loginKey(state, binding);
    const raw = await this.redis.commandArgs(['GETDEL', key]);
    response.clearCookie(cookie, { httpOnly: true, secure: this.config.secure, sameSite: 'lax', path: '/' });
    if (typeof raw !== 'string' || error !== undefined || typeof code !== 'string' || !code || code.length > 2048) {
      throw invalidLogin();
    }
    const challenge = openSealed<Challenge>(this.config.key, key, raw);
    return this.grant({
      grant_type: 'authorization_code', code, code_verifier: challenge.verifier, redirect_uri: this.config.redirect,
    }, challenge.nonce);
  }

  async refresh(previous: Grant): Promise<Grant> {
    const result = await this.grant({ grant_type: 'refresh_token', refresh_token: previous.refresh });
    if (result.identity.accountId !== previous.identity.accountId || result.admin !== previous.admin ||
        result.otpAt !== previous.otpAt) {
      await this.revoke(result.refresh);
      throw invalidLogin();
    }
    return result;
  }

  private async call(path: string, options: RequestInit) {
    const config = this.config;
    const response = await fetch(new URL(path, config.api), {
      ...options, redirect: 'error', signal: AbortSignal.timeout(intEnv('AUTH_HTTP_TIMEOUT_MS', 5000)),
    }).catch(() => { throw authUnavailable(); });
    if ([400, 401, 403].includes(response.status)) throw invalidLogin();
    if (!response.ok) throw authUnavailable();
    return response.json().catch(() => { throw authUnavailable(); }) as Promise<Record<string, unknown>>;
  }

  private async grant(params: Record<string, string>, nonce?: string): Promise<Grant> {
    const config = this.config;
    const result = await this.call('/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({ ...params, client_id: config.clientId, client_secret: config.secret }),
    });
    const { id_token: id, access_token: access, refresh_token: refresh } = result;
    if (typeof id !== 'string' || typeof access !== 'string' || typeof refresh !== 'string' || !refresh) {
      throw invalidLogin();
    }
    try {
      this.jwks ??= createRemoteJWKSet(new URL(config.jwks), { timeoutDuration: intEnv('AUTH_HTTP_TIMEOUT_MS', 5000) });
      const options = { issuer: config.issuer, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'iat'] };
      const identity = (await jwtVerify(id, this.jwks, { ...options, audience: config.clientId })).payload;
      const claims = (await jwtVerify(access, this.jwks, { ...options, audience: 'service:chat' })).payload;
      const now = Math.floor(Date.now() / 1000);
      if (identity.aud !== config.clientId || identity.sub !== claims.sub || claims.client_id !== config.clientId ||
          !Number.isSafeInteger(identity.iat) || identity.iat! > now + 30 ||
          !Number.isSafeInteger(claims.iat) || claims.iat! > now + 30 ||
          (identity.azp !== undefined && identity.azp !== config.clientId) ||
          (nonce !== undefined && identity.nonce !== nonce)) throw invalidLogin();
      return { ...verifiedIdentity(claims, now), access, refresh };
    } catch {
      throw invalidLogin();
    }
  }

  async confirmAdmin(grant: Grant) {
    if (!grant.admin || grant.otpAt === null || grant.otpAt + OTP_AGE <= Date.now() / 1000) throw invalidLogin();
    const user = await this.call('/oidc/userinfo', { headers: { authorization: 'Bearer ' + grant.access } });
    if (user.sub !== grant.identity.accountId || user[ADMIN_CLAIM] !== true || user[OTP_CLAIM] !== grant.otpAt) {
      throw invalidLogin();
    }
  }

  async revoke(refresh: string) {
    await this.call('/oauth/revoke', {
      method: 'POST', body: new URLSearchParams({ token: refresh, token_type_hint: 'refresh_token' }),
    }).catch(() => undefined);
  }
}
