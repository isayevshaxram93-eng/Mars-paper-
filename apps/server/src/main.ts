import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './app.factory';
import { loadEnv } from './config/env';

async function bootstrap(): Promise<void> {
  const env = loadEnv();
  const app = configureApp(await NestFactory.create(AppModule));
  await app.listen(env.PORT, env.HOST);
  Logger.log(`Сервер Mars Paper запущен: http://${env.HOST}:${env.PORT}/api/health`, 'Bootstrap');
}

bootstrap().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
