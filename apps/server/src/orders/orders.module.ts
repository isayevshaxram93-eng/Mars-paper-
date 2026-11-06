import { Module } from '@nestjs/common';
import { StockModule } from '../stock/stock.module';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

/** Модуль «Заказы» (Шаг 6): оформление, резерв, цех, фактический вес, выдача. */
@Module({ imports: [StockModule], controllers: [OrdersController], providers: [OrdersService] })
export class OrdersModule {}
