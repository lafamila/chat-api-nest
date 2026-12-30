import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ChatSession } from '../auth/auth.types';
import { SessionGuard } from '../auth/session.guard';
import { RequireChatFeature } from '../common/chat-feature';
import { CurrentSession } from '../common/current-session';
import { optionalString, pageLimit, requiredString } from '../common/input';
import { RateLimitGuard } from '../common/rate-limit.guard';
import { MessagesService } from './messages.service';

@UseGuards(SessionGuard, RateLimitGuard)
@RequireChatFeature('messages')
@Controller()
export class MessagesController {
  constructor(private readonly messages: MessagesService) {}

  @Post('messages')
  send(@CurrentSession() session: ChatSession, @Body() body: Record<string, unknown>) {
    return this.messages.send(
      session.account.id,
      requiredString(body.recipientAccountId, 'recipientAccountId', 100),
      requiredString(body.clientMessageId, 'clientMessageId', 128),
      requiredString(body.body, 'body', 4000),
    );
  }

  @Get('messages/:accountId')
  history(
    @CurrentSession() session: ChatSession,
    @Param('accountId') accountId: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.messages.history(
      session.account.id,
      requiredString(accountId, 'accountId', 100),
      pageLimit(limit),
      optionalString(cursor, 'cursor', 256),
    );
  }

  @Get('conversations')
  async conversations(@CurrentSession() session: ChatSession) {
    return { conversations: await this.messages.conversations(session.account.id) };
  }

  @Post('conversations/:accountId/read')
  markRead(
    @CurrentSession() session: ChatSession,
    @Param('accountId') accountId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.messages.markRead(
      session.account.id,
      requiredString(accountId, 'accountId', 100),
      requiredString(body.messageId, 'messageId', 100),
    );
  }
}
