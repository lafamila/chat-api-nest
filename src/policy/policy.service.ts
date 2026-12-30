import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { DatabaseService, Queryable } from '../database/database.service';

export const featureKeys = ['enabled', 'friends', 'messages', 'presence', 'extensions'] as const;
export type ChatPolicy = Record<typeof featureKeys[number], boolean>;
export const builtinPolicy: ChatPolicy = Object.freeze({
  enabled: true, friends: true, messages: true, presence: true, extensions: true,
});

export function dependentFlags(input: ChatPolicy): ChatPolicy {
  const enabled = input.enabled;
  const friends = enabled && input.friends;
  const presence = friends && input.presence;
  return { enabled, friends, messages: friends && input.messages, presence, extensions: presence && input.extensions };
}

export function parsePolicyEdit(body: unknown): { revision: number; flags: ChatPolicy } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('Invalid policy');
  const values = body as Record<string, unknown>;
  if (Object.keys(values).length !== featureKeys.length + 1 ||
      !featureKeys.every(key => typeof values[key] === 'boolean') ||
      typeof values.revision !== 'number' || !Number.isSafeInteger(values.revision) || values.revision < 1) {
    throw new BadRequestException('Provide only revision and all five boolean flags');
  }
  return { revision: values.revision, flags: dependentFlags(values as ChatPolicy) };
}

@Injectable()
export class PolicyService {
  constructor(private readonly db: DatabaseService) {}

  get(serviceKey: string): Promise<ChatPolicy | null> {
    return this.read(serviceKey);
  }

  async requireEnabled(serviceKey: string, db?: Queryable): Promise<ChatPolicy> {
    const policy = await this.read(serviceKey, db);
    if (!policy?.enabled) {
      throw new ForbiddenException({ code: 'CHAT_SERVICE_DISABLED', message: '이 서비스에서는 Chat을 이용할 수 없습니다.' });
    }
    return policy;
  }

  private async read(serviceKey: string, transaction?: Queryable): Promise<ChatPolicy | null> {
    // Reserved for the first-party, confidential browser flow, never bearer exchange.
    if (serviceKey === 'chat') return builtinPolicy;
    const result = await (transaction ?? this.db).query<ChatPolicy>(`
      SELECT enabled, friends, messages, presence, extensions FROM chat_service_policies
      WHERE service_key = $1 AND status = 'active'${transaction ? ' FOR SHARE' : ''}
    `, [serviceKey]);
    return result.rows[0] ?? null;
  }
}
