import { env } from '../config/env';

export interface WebConfig {
  origin: string;
  issuer: string;
  api: string;
  jwks: string;
  redirect: string;
  clientId: string;
  secret: string;
  key: Buffer;
  secure: boolean;
}

export const WEB_MAX_AGE = 12 * 60 * 60 * 1000;
export const OTP_AGE = 15 * 60;
export const LOGIN_AGE = 300;
export const ADMIN_CLAIM = 'https://lafamila.xyz/claims/superadmin';
export const OTP_CLAIM = 'https://lafamila.xyz/claims/otp_verified_at';

export function webConfig(): WebConfig | undefined {
  const origin = env('CHAT_PUBLIC_URL', '');
  if (!origin) return undefined;
  const issuer = env('AUTH_ISSUER_URL');
  for (const address of [origin, issuer]) {
    const url = new URL(address);
    const local = process.env.NODE_ENV !== 'production' && url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (address !== url.origin || (!local && url.protocol !== 'https:')) {
      throw new Error('Chat web and OhAuth require exact HTTPS origins (loopback HTTP for development only)');
    }
  }
  const key = env('CHAT_WEB_ENCRYPTION_KEY');
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error('Invalid CHAT_WEB_ENCRYPTION_KEY');
  return {
    origin, issuer,
    api: env('AUTH_API_BASE_URL', issuer),
    jwks: env('AUTH_JWKS_URL', issuer + '/oauth/jwks'),
    redirect: origin + '/auth/callback',
    clientId: env('CHAT_OIDC_CLIENT_ID'),
    secret: env('CHAT_OIDC_CLIENT_SECRET'),
    key: Buffer.from(key, 'hex'),
    secure: origin.startsWith('https:'),
  };
}
