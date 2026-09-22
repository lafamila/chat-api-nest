import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { intEnv } from '../config/env';
import { PresenceService } from './presence.service';
import { RealtimeService } from './realtime.service';
import { RedisService } from './redis.service';

@Injectable()
export class PresenceExpiryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PresenceExpiryService.name);
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly redis: RedisService,
    private readonly presence: PresenceService,
    private readonly realtime: RealtimeService,
  ) {}

  onModuleInit(): void {
    const intervalMs = Math.max(1000, this.presence.heartbeatSeconds() * 1000);
    this.timer = setInterval(() => void this.reap(intervalMs), intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  async reapNow(): Promise<void> {
    await this.reap(Math.max(1000, this.presence.heartbeatSeconds() * 1000));
  }

  private async reap(intervalMs: number): Promise<void> {
    try {
      const acquired = await this.redis.acquireLease('presence-reaper', randomUUID(), Math.ceil(intervalMs / 1000) + 1);
      if (!acquired) {
        return;
      }
      const deadline = Date.now() + intEnv('PRESENCE_REAPER_BUDGET_MS', 2000);
      do {
        const accounts = await this.presence.reapExpiredAccounts();
        await Promise.all(accounts.map((accountId) => this.realtime.publishPresence(accountId)));
        if (accounts.length < 100) {
          break;
        }
      } while (Date.now() < deadline);
    } catch (error) {
      this.logger.warn(`Presence expiry reconciliation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
