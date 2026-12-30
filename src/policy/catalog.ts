import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env, intEnv } from '../config/env';

export interface ServiceMetadata {
  id: string;
  serviceKey: string;
  name: string;
  category: string;
  status: 'active' | 'disabled' | 'archived';
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const eventTypes = new Set(['service.created', 'service.updated', 'service.disabled', 'service.archived']);

export interface ServiceEvent {
  id: string;
  type: string;
  occurredAt: string;
  serviceKey: 'chat';
  data: { serviceId: string; serviceKey: string; status: ServiceMetadata['status'] };
}

export function parseCatalog(input: unknown): ServiceMetadata[] {
  const rows = (input as { services?: unknown })?.services;
  const invalid = () => new ServiceUnavailableException('Invalid OhAuth service list');
  if (!Array.isArray(rows)) throw invalid();
  const keys = new Set<string>();
  const ids = new Set<string>();
  const result = rows.map((row: ServiceMetadata) => {
    if (!row || typeof row.id !== 'string' || !uuid.test(row.id) || ids.has(row.id.toLowerCase()) ||
        typeof row.serviceKey !== 'string' || !row.serviceKey || row.serviceKey.trim() !== row.serviceKey ||
        keys.has(row.serviceKey) || typeof row.name !== 'string' || !row.name.trim() ||
        typeof row.category !== 'string' || !row.category || !['active', 'disabled', 'archived'].includes(row.status)) {
      throw invalid();
    }
    const id = row.id.toLowerCase();
    ids.add(id);
    keys.add(row.serviceKey);
    return { id, serviceKey: row.serviceKey, name: row.name, category: row.category, status: row.status };
  });
  // A successful response from Chat's credential must include its own registration.
  // Never interpret an empty/truncated error response as removal of every service.
  if (!keys.has('chat')) throw invalid();
  return result;
}

export async function fetchCatalog(): Promise<ServiceMetadata[]> {
  try {
    const response = await fetch(new URL('/api/internal/services', env('AUTH_API_BASE_URL', env('AUTH_ISSUER_URL'))), {
      redirect: 'error',
      headers: {
        'x-auth-service-key-id': env('AUTH_SERVICE_KEY_ID'),
        'x-auth-service-secret': env('AUTH_SERVICE_SECRET'),
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(intEnv('AUTH_HTTP_TIMEOUT_MS', 5000)),
    });
    if (response.ok) return parseCatalog(await response.json());
  } catch {
    // Do not return the upstream body, URL or authorization headers to the caller.
  }
  throw new ServiceUnavailableException('OhAuth 서비스 목록을 갱신하지 못했습니다.');
}

export function verifyServiceEvent(
  raw: Buffer | undefined, event: unknown, id?: string, time?: string, signature?: string,
): ServiceEvent {
  const secret = env('CHAT_SERVICE_WEBHOOK_SECRET', '');
  const invalid = () => new UnauthorizedException('Invalid service webhook');
  if (secret.length < 32 || !raw || raw.length > 16_384 || !id || !uuid.test(id) ||
      !time || !/^\d{10}$/.test(time) || Math.abs(Math.floor(Date.now() / 1000) - Number(time)) > 300 ||
      !signature || !/^v1=[0-9a-f]{64}$/.test(signature)) throw invalid();
  const expected = createHmac('sha256', secret).update(time + '.').update(raw).digest();
  if (!timingSafeEqual(Buffer.from(signature.slice(3), 'hex'), expected)) throw invalid();
  const value = event as ServiceEvent;
  if (!value || value.id !== id || value.serviceKey !== 'chat' || typeof value.type !== 'string' ||
      !eventTypes.has(value.type) || typeof value.occurredAt !== 'string' ||
      !Number.isFinite(Date.parse(value.occurredAt)) || Date.parse(value.occurredAt) > Date.now() + 300_000 ||
      typeof value.data?.serviceId !== 'string' || !uuid.test(value.data.serviceId) ||
      typeof value.data.serviceKey !== 'string' || !value.data.serviceKey.trim() ||
      !['active','disabled','archived'].includes(value.data.status) ||
      (value.type === 'service.disabled' && value.data.status !== 'disabled') ||
      (value.type === 'service.archived' && value.data.status !== 'archived')) throw invalid();
  return value;
}
