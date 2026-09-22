import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { RequestWithChatSession } from './auth.types';
import { SessionService } from './session.service';

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly sessions: SessionService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithChatSession>();
    request.chatSession = await this.sessions.requireToken(this.bearer(request.headers.authorization));
    return true;
  }

  private bearer(header: string | undefined): string {
    const [scheme, token, extra] = (header ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token || extra) {
      throw new UnauthorizedException('A bearer chat session token is required');
    }
    return token;
  }
}
