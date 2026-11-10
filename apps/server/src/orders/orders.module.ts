import { Module } from '@nestjs/common';
import { FinanceModule } from '../finance/finance.module';
import { StockModule } from '../stock/stock.module';
import { OrdersController, SheetBatchesController } from './orders.controller';
import { OrdersService } from './orders.service';
import { WaybillsController } from './waybills.controller';
import { WaybillsService } from './waybills.service';

/** Модуль «Заказы» (Шаг 6): оформление, резерв, цех, фактический вес, выдача. */
@Module({ imports: [StockModule, FinanceModule], controllers: [OrdersController, SheetBatchesController, WaybillsController], providers: [OrdersService, WaybillsService], exports: [OrdersService, WaybillsService] })
export class OrdersModule {}
