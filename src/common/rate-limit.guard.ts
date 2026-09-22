import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { ChatSession, RequestWithChatSession } from '../auth/auth.types';
import { intEnv } from '../config/env';
import { RedisService } from '../realtime/redis.service';

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(private readonly redis: RedisService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithChatSession>();
    const session = request.chatSession as ChatSession | undefined;
    const key = `${session?.account.id ?? request.ip}:${Math.floor(Date.now() / 60_000)}`;
    const count = await this.redis.incrementWindow(key, 70);
    if (count > intEnv('CHAT_RATE_LIMIT_PER_MINUTE', 120)) {
      throw new HttpException('Rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}

@Injectable()
export class ExchangeRateLimitGuard implements CanActivate {
  constructor(private readonly redis: RedisService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const key = `exchange:${request.ip}:${Math.floor(Date.now() / 60_000)}`;
    const count = await this.redis.incrementWindow(key, 70);
    if (count > intEnv('CHAT_EXCHANGE_RATE_LIMIT_PER_MINUTE', 20)) {
      throw new HttpException('Exchange rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
