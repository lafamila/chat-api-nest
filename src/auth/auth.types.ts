import type { Request } from 'express';

export const SERVICE_CLAIM = 'https://lafamila.xyz/claims/service';

export interface SourceIdentity {
  accountId: string;
  loginId: string;
  name: string;
  serviceKey: string;
  permission: string;
  expiresAt: number;
}

export interface ChatSession {
  id: string;
  account: { id: string; loginId: string; name: string };
  serviceKey: string;
  expiresAt: number;
}

export interface RequestWithChatSession extends Request {
  chatSession: ChatSession;
}
