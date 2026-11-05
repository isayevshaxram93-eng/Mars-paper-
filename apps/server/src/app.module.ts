import { Module } from '@nestjs/common';
import { DbModule } from './db/db.module';
import { HealthModule } from './health/health.module';

/**
 * Корневой модуль. Модули Этапа 1 (доступ, клиенты, каталог, склад,
 * заказы, финансы, управление) подключаются здесь по мере готовности шагов.
 */
@Module({ imports: [DbModule, HealthModule] })
export class AppModule {}
