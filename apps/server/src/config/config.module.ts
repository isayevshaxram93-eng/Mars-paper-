import { Global, Module } from '@nestjs/common';
import { loadEnv } from './env';

export const APP_ENV = Symbol('APP_ENV');

/** Настройки из .env, проверенные при запуске, доступны всем модулям. */
@Global()
@Module({
  providers: [{ provide: APP_ENV, useFactory: () => loadEnv() }],
  exports: [APP_ENV],
})
export class ConfigModule {}
