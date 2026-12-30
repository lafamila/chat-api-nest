import { Controller, Delete, HttpCode, HttpStatus, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { RequireChatFeature } from '../common/chat-feature';
import { CurrentSession } from '../common/current-session';
import { ExchangeRateLimitGuard, RateLimitGuard } from '../common/rate-limit.guard';
import { RealtimeService } from '../realtime/realtime.service';
import { AuthService } from './auth.service';
import { ChatSession } from './auth.types';
import { SessionGuard } from './session.guard';
import { SessionService } from './session.service';

@Controller('session')
export class SessionController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
    private readonly realtime: RealtimeService,
  ) {}

  @UseGuards(ExchangeRateLimitGuard)
  @Post('exchange')
  async exchange(@Req() request: Request) {
    const identity = await this.auth.verifyAccessToken(this.bearer(request.headers.authorization));
    const { token, session } = await this.sessions.exchange(identity);
    return {
      token,
      sessionId: session.id,
      expiresAt: new Date(session.expiresAt).toISOString(),
      serviceKey: session.serviceKey,
      account: session.account,
    };
  }

  @UseGuards(SessionGuard, RateLimitGuard)
  @RequireChatFeature('enabled')
  @Delete('current')
  @HttpCode(HttpStatus.NO_CONTENT)
  async revoke(@CurrentSession() session: ChatSession): Promise<void> {
    if (await this.sessions.revoke(session.id, session.account.id)) {
      await this.realtime.closeSession(session.id);
    }
  }

  private bearer(header: string | undefined): string {
    const token = /^Bearer ([^\s,]+)$/i.exec(header ?? '')?.[1];
    if (!token) {
      throw new UnauthorizedException('A bearer auth access token is required');
    }
    return token;
  }
}
