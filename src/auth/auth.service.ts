import { Injectable, UnauthorizedException } from '@nestjs/common';
import { createRemoteJWKSet, jwtVerify, JWTVerifyGetKey } from 'jose';
import { env, intEnv } from '../config/env';
import { LOCAL_LOGIN_ID_CLAIM, SERVICE_CLAIM, SourceIdentity } from './auth.types';

@Injectable()
export class AuthService {
  private jwks?: JWTVerifyGetKey;
  private discoveredJwksUrl?: string;

  async verifyAccessToken(token: string): Promise<SourceIdentity> {
    try {
      const result = await jwtVerify(token, await this.getJwks(), {
        algorithms: ['RS256'],
        issuer: env('AUTH_ISSUER_URL', 'http://localhost:3032'),
        requiredClaims: ['aud', 'sub', 'exp'],
      });
      const claims = result.payload as Record<string, unknown>;
      const service = claims[SERVICE_CLAIM];
      if (!service || typeof service !== 'object' || Array.isArray(service)) {
        throw new Error('Token is missing service claim');
      }
      const serviceClaim = service as Record<string, unknown>;
      const serviceKey = this.requiredClaim(serviceClaim.key, 'service key');
      const permission = this.requiredClaim(serviceClaim.permission, 'service permission');
      // The browser's own service is never an external exchange source.
      if (serviceKey === 'chat' || serviceKey !== serviceClaim.key || !this.audienceMatches(result.payload.aud, serviceKey)) {
        throw new Error('Token audience and service claim do not match');
      }
      if (typeof result.payload.sub !== 'string' || !result.payload.sub.trim() || !result.payload.exp) {
        throw new Error('Token is missing subject or expiry');
      }
      return {
        accountId: result.payload.sub,
        loginId: this.localLoginId(claims),
        name: this.requiredClaim(claims.name, 'name'),
        serviceKey,
        permission,
        expiresAt: result.payload.exp * 1000,
      };
    } catch (error) {
      throw new UnauthorizedException(error instanceof Error ? error.message : 'Invalid bearer token');
    }
  }

  private audienceMatches(audience: string | string[] | undefined, serviceKey: string): boolean {
    const expected = `service:${serviceKey}`;
    return typeof audience === 'string' ? audience === expected
      : Array.isArray(audience) && audience.includes(expected)
        && audience.every(value => typeof value === 'string' && (!value.startsWith('service:') || value === expected));
  }

  private requiredClaim(value: unknown, name: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`Token is missing ${name}`);
    }
    return value.trim();
  }

  private localLoginId(claims: Record<string, unknown>): string | null {
    if (!Object.prototype.hasOwnProperty.call(claims, LOCAL_LOGIN_ID_CLAIM)) {
      return this.requiredClaim(claims.preferred_username, 'preferred_username');
    }
    const value = claims[LOCAL_LOGIN_ID_CLAIM];
    return value === null ? null : this.requiredClaim(value, LOCAL_LOGIN_ID_CLAIM);
  }

  private async getJwks(): Promise<JWTVerifyGetKey> {
    if (this.jwks) {
      return this.jwks;
    }
    const configured = process.env.AUTH_JWKS_URL?.trim();
    this.jwks = createRemoteJWKSet(new URL(configured || await this.discoverJwksUrl()));
    return this.jwks;
  }

  private async discoverJwksUrl(): Promise<string> {
    if (this.discoveredJwksUrl) {
      return this.discoveredJwksUrl;
    }
    const issuer = env('AUTH_ISSUER_URL', 'http://localhost:3032').replace(/\/$/, '');
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, {
      signal: AbortSignal.timeout(intEnv('AUTH_HTTP_TIMEOUT_MS', 5000)),
    });
    if (!response.ok) {
      throw new Error('Unable to load auth discovery metadata');
    }
    const metadata = await response.json() as Record<string, unknown>;
    if (typeof metadata.jwks_uri !== 'string') {
      throw new Error('Auth discovery metadata is missing jwks_uri');
    }
    this.discoveredJwksUrl = metadata.jwks_uri;
    return this.discoveredJwksUrl;
  }
}
