import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { listEnv } from './config/env';
import { webPaths } from './web/web.controller';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { rawBody: true });
  const origins = listEnv('CHAT_ALLOWED_ORIGINS');
  app.enableCors({ origin: origins.length > 0 ? origins : false });
  app.setGlobalPrefix('api', { exclude: webPaths });
  await app.listen(Number(process.env.PORT ?? 3044), process.env.HOST ?? '0.0.0.0');
}

void bootstrap();
