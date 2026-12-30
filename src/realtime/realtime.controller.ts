import { BadRequestException, Body, Controller, Get, Patch, Post, ServiceUnavailableException, Sse, UseGuards } from '@nestjs/common';
import { Observable } from 'rxjs';
import { ChatSession } from '../auth/auth.types';
import { SessionGuard } from '../auth/session.guard';
import { RequireChatFeature } from '../common/chat-feature';
import { CurrentSession } from '../common/current-session';
import { requiredString } from '../common/input';
import { RateLimitGuard } from '../common/rate-limit.guard';
import { PresencePreference, PresenceService } from './presence.service';
import { RealtimeService } from './realtime.service';

@UseGuards(SessionGuard, RateLimitGuard)
@RequireChatFeature('presence')
@Controller()
export class RealtimeController {
  constructor(
    private readonly realtime: RealtimeService,
    private readonly presence: PresenceService,
  ) {}

  @Sse('events')
  @RequireChatFeature('enabled')
  events(@CurrentSession() session: ChatSession): Observable<unknown> {
    if (!this.realtime.isReady()) {
      throw new ServiceUnavailableException('Realtime subscriber is reconnecting');
    }
    return this.realtime.stream(session);
  }

  @Get('presence')
  async list(@CurrentSession() session: ChatSession) {
    return { presence: await this.presence.listFriendViews(session.account.id) };
  }

  @Patch('presence/preference')
  async preference(@CurrentSession() session: ChatSession, @Body() body: Record<string, unknown>) {
    const status = requiredString(body.status, 'status', 16) as PresencePreference;
    if (!['online', 'away', 'invisible'].includes(status)) {
      throw new BadRequestException('status must be online, away, or invisible');
    }
    await this.presence.setPreference(session.account.id, status);
    await this.realtime.publishPresence(session.account.id);
    return { status };
  }

  @Post('presence/heartbeat')
  async heartbeat(@CurrentSession() session: ChatSession, @Body() body: Record<string, unknown>) {
    const connectionId = requiredString(body.connectionId, 'connectionId', 64);
    await this.presence.heartbeat(session, connectionId);
    return { ok: true };
  }
}
