import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { CatalogModule } from './catalog/catalog.module';
import { StockModule } from './stock/stock.module';
import { OrdersModule } from './orders/orders.module';
import { FinanceModule } from './finance/finance.module';
import { ClientsModule } from './clients/clients.module';
import { ConfigModule } from './config/config.module';
import { DbModule } from './db/db.module';
import { HealthModule } from './health/health.module';

/**
 * Корневой модуль. Модули Этапа 1 (клиенты, каталог, склад, заказы,
 * финансы, управление) подключаются здесь по мере готовности шагов.
 */
@Module({ imports: [ConfigModule, DbModule, AuthModule, ClientsModule, CatalogModule, StockModule, OrdersModule, FinanceModule, HealthModule] })
export class AppModule {}
