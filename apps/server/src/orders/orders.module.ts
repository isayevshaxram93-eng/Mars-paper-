import { Module } from '@nestjs/common';
import { FinanceModule } from '../finance/finance.module';
import { StockModule } from '../stock/stock.module';
import { OrdersController, SheetBatchesController } from './orders.controller';
import { OrdersService } from './orders.service';
import { WaybillsController } from './waybills.controller';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';
import { WaybillsService } from './waybills.service';

/** Модуль «Заказы» (Шаг 6): оформление, резерв, цех, фактический вес, выдача. */
@Module({ imports: [StockModule, FinanceModule], controllers: [OrdersController, SheetBatchesController, WaybillsController, InvoicesController], providers: [OrdersService, WaybillsService, InvoicesService], exports: [OrdersService, WaybillsService, InvoicesService] })
export class OrdersModule {}
