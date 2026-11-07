import { Module } from '@nestjs/common';
import { StockModule } from '../stock/stock.module';
import { OrdersController, SettingsController, SheetBatchesController } from './orders.controller';
import { OrdersService } from './orders.service';

/** Модуль «Заказы» (Шаг 6): оформление, резерв, цех, фактический вес, выдача. */
@Module({ imports: [StockModule], controllers: [OrdersController, SettingsController, SheetBatchesController], providers: [OrdersService] })
export class OrdersModule {}
