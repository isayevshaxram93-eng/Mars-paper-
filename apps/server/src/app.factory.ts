import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { loadEnv } from './config/env';

/** Общие настройки приложения — одинаковые в работе и в тестах. */
export function configureApp<T extends INestApplication>(app: T): T {
  const env = loadEnv();
  app.setGlobalPrefix('api');
  app.use(helmet());
  // За прокси (Caddy при размещении) адрес сотрудника берётся из заголовка прокси.
  if (env.TRUST_PROXY) (app as unknown as NestExpressApplication).set('trust proxy', 1);
  app.enableShutdownHooks();
  return app;
}
