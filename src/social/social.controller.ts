import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ChatSession } from '../auth/auth.types';
import { SessionGuard } from '../auth/session.guard';
import { RequireChatFeature } from '../common/chat-feature';
import { CurrentSession } from '../common/current-session';
import { optionalString, requiredString } from '../common/input';
import { RateLimitGuard } from '../common/rate-limit.guard';
import { SocialService } from './social.service';

@UseGuards(SessionGuard, RateLimitGuard)
@RequireChatFeature('friends')
@Controller()
export class SocialController {
  constructor(private readonly social: SocialService) {}

  @Get('profile')
  @RequireChatFeature('enabled')
  profile(@CurrentSession() session: ChatSession) {
    return this.social.profile(session.account.id);
  }

  @Patch('profile')
  @RequireChatFeature('enabled')
  updateProfile(@CurrentSession() session: ChatSession, @Body() body: Record<string, unknown>) {
    return this.social.updateProfile(session.account.id, requiredString(body.name, 'name', 100));
  }

  @Get('accounts/lookup')
  async lookup(
    @CurrentSession() session: ChatSession,
    @Query('loginId') loginIdValue?: string,
    @Query('name') nameValue?: string,
  ) {
    const loginId = optionalString(loginIdValue, 'loginId', 100);
    const name = optionalString(nameValue, 'name', 100);
    if (Boolean(loginId) === Boolean(name)) {
      throw new BadRequestException('Provide exactly one of loginId or name');
    }
    return { accounts: await this.social.lookup(session.account.id, { loginId, name }) };
  }

  @Get('friend-requests')
  listRequests(@CurrentSession() session: ChatSession) {
    return this.social.listRequests(session.account.id);
  }

  @Post('friend-requests')
  createRequest(@CurrentSession() session: ChatSession, @Body() body: Record<string, unknown>) {
    return this.social.createRequest(session.account.id, requiredString(body.accountId, 'accountId', 100));
  }

  @Post('friend-requests/:id/accept')
  accept(@CurrentSession() session: ChatSession, @Param('id') id: string) {
    return this.social.acceptRequest(session.account.id, requiredString(id, 'id', 100));
  }

  @Post('friend-requests/:id/reject')
  reject(@CurrentSession() session: ChatSession, @Param('id') id: string) {
    return this.social.rejectRequest(session.account.id, requiredString(id, 'id', 100));
  }

  @Post('friend-requests/:id/cancel')
  cancel(@CurrentSession() session: ChatSession, @Param('id') id: string) {
    return this.social.cancelRequest(session.account.id, requiredString(id, 'id', 100));
  }

  @Get('friends')
  async friends(@CurrentSession() session: ChatSession) {
    return { friends: await this.social.listFriends(session.account.id) };
  }

  @Delete('friends/:accountId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeFriend(@CurrentSession() session: ChatSession, @Param('accountId') accountId: string) {
    return this.social.removeFriend(session.account.id, requiredString(accountId, 'accountId', 100));
  }

  @Get('blocks')
  async blocks(@CurrentSession() session: ChatSession) {
    return { blocks: await this.social.listBlocks(session.account.id) };
  }

  @Post('blocks')
  block(@CurrentSession() session: ChatSession, @Body() body: Record<string, unknown>) {
    return this.social.block(session.account.id, requiredString(body.accountId, 'accountId', 100));
  }

  @Delete('blocks/:accountId')
  @HttpCode(HttpStatus.NO_CONTENT)
  unblock(@CurrentSession() session: ChatSession, @Param('accountId') accountId: string) {
    return this.social.unblock(session.account.id, requiredString(accountId, 'accountId', 100));
  }
}
