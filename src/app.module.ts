import { Module } from '@nestjs/common';
import { AuthService } from './auth/auth.service';
import { AuthDirectoryService } from './auth/auth-directory.service';
import { SessionController } from './auth/session.controller';
import { SessionGuard } from './auth/session.guard';
import { SessionService } from './auth/session.service';
import { ExchangeRateLimitGuard, RateLimitGuard } from './common/rate-limit.guard';
import { DatabaseService } from './database/database.service';
import { HealthController } from './health.controller';
import { ExtensionEventsController } from './messages/extension-events.controller';
import { ExtensionEventsService } from './messages/extension-events.service';
import { MessagesController } from './messages/messages.controller';
import { MessagesService } from './messages/messages.service';
import { PresenceService } from './realtime/presence.service';
import { PresenceExpiryService } from './realtime/presence-expiry.service';
import { RealtimeController } from './realtime/realtime.controller';
import { RealtimeService } from './realtime/realtime.service';
import { RedisService } from './realtime/redis.service';
import { SocialController } from './social/social.controller';
import { SocialService } from './social/social.service';
import { PolicyService } from './policy/policy.service';
import { ServiceControlController } from './policy/service-control.controller';
import { ServiceControlService } from './policy/service-control.service';
import { WebController } from './web/web.controller';
import { WebOidcService } from './web/web-oidc.service';
import { WebSessionService } from './web/web-session.service';

@Module({
  controllers: [
    HealthController,
    SessionController,
    SocialController,
    MessagesController,
    ExtensionEventsController,
    WebController,
    ServiceControlController,
    RealtimeController,
  ],
  providers: [
    DatabaseService,
    RedisService,
    AuthService,
    AuthDirectoryService,
    SessionService,
    SessionGuard,
    RateLimitGuard,
    ExchangeRateLimitGuard,
    PresenceService,
    RealtimeService,
    PresenceExpiryService,
    SocialService,
    MessagesService,
    PolicyService,
    ServiceControlService,
    WebOidcService,
    WebSessionService,
    ExtensionEventsService,
  ],
})
export class AppModule {}
