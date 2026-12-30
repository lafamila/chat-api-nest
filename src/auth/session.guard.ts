import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CHAT_FEATURE, ChatFeature } from '../common/chat-feature';
import { featureKeys } from '../policy/policy.service';
import { WebSessionService } from '../web/web-session.service';
import { RequestWithChatSession } from './auth.types';
import { SessionService } from './session.service';

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly sessions: SessionService,
    private readonly webSessions: WebSessionService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const feature = this.reflector.getAllAndOverride<ChatFeature>(CHAT_FEATURE, [context.getHandler(), context.getClass()]);
    if (!featureKeys.includes(feature)) throw new ForbiddenException();
    const request = context.switchToHttp().getRequest<RequestWithChatSession>();
    const header = request.headers.authorization;
    if (header === undefined) {
      const session = await this.webSessions.requireChat(request);
      if (session.serviceKey !== 'chat') throw new UnauthorizedException();
      request.chatSession = session;
      return true;
    }
    const token = /^Bearer ([^\s,]+)$/i.exec(header)?.[1];
    if (!token) throw new UnauthorizedException('A bearer chat session token is required');
    const session = await this.sessions.requireToken(token, feature);
    if (session.serviceKey === 'chat') throw new UnauthorizedException();
    request.chatSession = session;
    return true;
  }
}
