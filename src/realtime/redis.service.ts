import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createClient } from 'redis';
import { Observable, Subject } from 'rxjs';
import { env, intEnv } from '../config/env';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly command = createClient({
    url: env('REDIS_URL', 'redis://localhost:6379'),
    disableOfflineQueue: true,
    socket: { connectTimeout: intEnv('REDIS_CONNECT_TIMEOUT_MS', 3000) },
  });
  private readonly subscriber = this.command.duplicate();
  private readonly interruptionSubject = new Subject<number>();
  private readyGeneration = 0;
  private interruptionGeneration = 0;
  private subscriberReadyState = false;
  readonly prefix = env('REDIS_PREFIX', 'chat');

  constructor() {
    this.command.on('error', (error) => this.logger.warn(`Redis command error: ${error.message}`));
    this.subscriber.on('error', (error) => {
      this.logger.warn(`Redis subscriber error: ${error.message}`);
      this.markSubscriberInterrupted();
    });
    this.subscriber.on('ready', () => {
      this.subscriberReadyState = true;
      this.readyGeneration += 1;
    });
    this.subscriber.on('reconnecting', () => this.markSubscriberInterrupted());
    this.subscriber.on('end', () => this.markSubscriberInterrupted());
  }

  async onModuleInit(): Promise<void> {
    try {
      await Promise.all([
        this.withTimeout(this.command.connect(), 'command connect'),
        this.withTimeout(this.subscriber.connect(), 'subscriber connect'),
      ]);
    } catch (error) {
      this.command.destroy();
      this.subscriber.destroy();
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.markSubscriberInterrupted();
    await Promise.all([
      this.command.isOpen ? this.withTimeout(this.command.quit(), 'command quit') : Promise.resolve(),
      this.subscriber.isOpen ? this.withTimeout(this.subscriber.quit(), 'subscriber quit') : Promise.resolve(),
    ]);
  }

  async commandArgs(args: string[]): Promise<unknown> {
    return this.withTimeout(this.command.sendCommand(args), args[0] ?? 'command');
  }

  async publish(channel: string, payload: unknown): Promise<void> {
    await this.withTimeout(
      this.command.publish(this.key(channel), JSON.stringify(payload)),
      `publish ${channel}`,
    );
  }

  async subscribe(channel: string, listener: (payload: string) => void): Promise<void> {
    await this.withTimeout(this.subscriber.subscribe(this.key(channel), listener), `subscribe ${channel}`);
  }

  async unsubscribe(channel: string): Promise<void> {
    if (this.subscriber.isOpen) {
      await this.withTimeout(this.subscriber.unsubscribe(this.key(channel)), `unsubscribe ${channel}`);
    }
  }

  async incrementWindow(key: string, seconds: number): Promise<number> {
    const fullKey = this.key(`rate:${key}`);
    const count = Number(await this.withTimeout(this.command.sendCommand(['INCR', fullKey]), 'rate increment'));
    if (count === 1) {
      await this.withTimeout(this.command.sendCommand(['EXPIRE', fullKey, String(seconds)]), 'rate expiry');
    }
    return count;
  }

  async acquireLease(key: string, value: string, seconds: number): Promise<boolean> {
    const result = await this.withTimeout(this.command.sendCommand([
      'SET', this.key(`lease:${key}`), value, 'NX', 'EX', String(seconds),
    ]), 'lease acquire');
    return String(result) === 'OK';
  }

  isSubscriberReady(): boolean {
    return this.subscriberReadyState && this.subscriber.isReady;
  }

  realtimeEpoch(): { ready: number; disconnected: number } {
    return { ready: this.readyGeneration, disconnected: this.interruptionGeneration };
  }

  interruptions(): Observable<number> {
    return this.interruptionSubject.asObservable();
  }

  key(suffix: string): string {
    return `${this.prefix}:${suffix}`;
  }

  private markSubscriberInterrupted(): void {
    if (!this.subscriberReadyState) {
      return;
    }
    this.subscriberReadyState = false;
    this.interruptionGeneration += 1;
    this.interruptionSubject.next(this.interruptionGeneration);
  }

  private async withTimeout<T>(promise: Promise<T>, operation: string): Promise<T> {
    const timeoutMs = intEnv('REDIS_COMMAND_TIMEOUT_MS', 1500);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error(`Redis ${operation} timed out after ${timeoutMs}ms`)), timeoutMs);
          timeout.unref?.();
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}
