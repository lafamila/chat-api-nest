import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ChatSession } from '../auth/auth.types';
import { SessionGuard } from '../auth/session.guard';
import { RequireChatFeature } from '../common/chat-feature';
import { CurrentSession } from '../common/current-session';
import { boundedJson, requiredString } from '../common/input';
import { RateLimitGuard } from '../common/rate-limit.guard';
import { ExtensionEventsService } from './extension-events.service';

@UseGuards(SessionGuard, RateLimitGuard)
@RequireChatFeature('extensions')
@Controller('extension-events')
export class ExtensionEventsController {
  constructor(private readonly events: ExtensionEventsService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  send(@CurrentSession() session: ChatSession, @Body() body: Record<string, unknown>) {
    return this.events.send(
      session,
      requiredString(body.recipientAccountId, 'recipientAccountId', 100),
      requiredString(body.type, 'type', 100),
      boundedJson(body.payload, 'payload', 16_384),
    );
  }
}
