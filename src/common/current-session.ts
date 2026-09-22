import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { ChatSession, RequestWithChatSession } from '../auth/auth.types';

export const CurrentSession = createParamDecorator(
  (_data: unknown, context: ExecutionContext): ChatSession => {
    const request = context.switchToHttp().getRequest<RequestWithChatSession>();
    return request.chatSession;
  },
);
