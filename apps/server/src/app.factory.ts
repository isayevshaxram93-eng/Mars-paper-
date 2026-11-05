import type { INestApplication } from '@nestjs/common';
import helmet from 'helmet';

/** Общие настройки приложения — одинаковые в работе и в тестах. */
export function configureApp(app: INestApplication): INestApplication {
  app.setGlobalPrefix('api');
  app.use(helmet());
  app.enableShutdownHooks();
  return app;
}
