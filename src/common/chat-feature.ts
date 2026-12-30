import { SetMetadata } from '@nestjs/common';
import { ChatPolicy, dependentFlags } from '../policy/policy.service';

export type ChatFeature = keyof ChatPolicy;
export const CHAT_FEATURE = Symbol('chat.feature');
export const RequireChatFeature = (feature: ChatFeature) => SetMetadata(CHAT_FEATURE, feature);

export function allowsFeature(policy: ChatPolicy | null, feature: ChatFeature): boolean {
  return policy !== null && dependentFlags(policy)[feature] === true;
}
