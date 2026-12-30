import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

export function randomToken() {
  return randomBytes(32).toString('base64url');
}

export function digest(value: string) {
  return createHash('sha256').update(value).digest('base64url');
}

export function cookieValue(request: Request, name: string) {
  const values = (request.headers.cookie ?? '').split(';').map(c => c.trim())
    .filter(c => c.startsWith(name + '='));
  if (values.length !== 1) return undefined;
  const raw = values[0].slice(name.length + 1);
  return /^[a-zA-Z0-9_-]{43}$/.test(raw) ? raw : undefined;
}

export function csrfToken(key: Buffer, cookie: string) {
  return createHmac('sha256', key).update('chat:csrf:' + cookie).digest('base64url');
}

export function checkBrowserRequest(request: Request, origin: string, csrf: string, bootstrap = false) {
  const mutation = !['GET', 'HEAD'].includes(request.method);
  const supplied = request.get('origin');
  const site = request.get('sec-fetch-site');
  if ((mutation || supplied) && supplied !== origin) throw new ForbiddenException('Invalid request origin');
  if (site && site !== 'same-origin' && site !== 'none' && request.get('sec-fetch-mode') !== 'navigate') {
    throw new ForbiddenException('Cross-origin browser session');
  }
  // Only a fresh document or its initial /web/me may start without a page binding.
  // A cookie change in another tab must not silently switch this page's inbox or stream.
  const given = request.get('x-csrf-token');
  if (bootstrap && !mutation && given === undefined) return;
  if (!given || !/^[a-zA-Z0-9_-]{43}$/.test(given)) throw new ForbiddenException('Missing session binding');
  if (!timingSafeEqual(Buffer.from(given), Buffer.from(csrf))) {
    throw new UnauthorizedException('Chat session changed');
  }
}

// Bind ciphertext to this particular login or session; rows cannot be swapped.
export function seal(key: Buffer, context: string, value: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64url');
}

export function openSealed<T>(key: Buffer, context: string, sealed: string): T {
  try {
    const bytes = Buffer.from(sealed, 'base64url');
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    cipher.setAAD(Buffer.from(context));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8')) as T;
  } catch {
    throw new UnauthorizedException('Invalid browser session');
  }
}
