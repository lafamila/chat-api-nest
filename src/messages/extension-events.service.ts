import { ForbiddenException, Injectable } from '@nestjs/common';
import { ChatSession } from '../auth/auth.types';
import { PresenceService } from '../realtime/presence.service';
import { RealtimeService } from '../realtime/realtime.service';
import { SocialService } from '../social/social.service';

@Injectable()
export class ExtensionEventsService {
  constructor(
    private readonly social: SocialService,
    private readonly presence: PresenceService,
    private readonly realtime: RealtimeService,
  ) {}

  async send(session: ChatSession, recipientAccountId: string, type: string, payload: unknown) {
    await this.social.assertFriends(session.account.id, recipientAccountId);
    const [senderVisible, recipientVisible] = await Promise.all([
      this.presence.hasVisibleService(session.account.id, session.serviceKey),
      this.presence.hasVisibleService(recipientAccountId, session.serviceKey),
    ]);
    if (!senderVisible || !recipientVisible) {
      throw new ForbiddenException('Both friends must have visible presence in the sender service');
    }
    const event = {
      senderAccountId: session.account.id,
      serviceKey: session.serviceKey,
      type,
      payload,
    };
    await this.realtime.publishToAccounts([recipientAccountId], 'extension.event', event, {
      kind: 'visibleSameService',
      actorAccountId: session.account.id,
      serviceKey: session.serviceKey,
    });
    return event;
  }
}
