import { Module } from '@nestjs/common';
import { StockController } from './stock.controller';
import { StockService } from './stock.service';

/** Модуль «Склад-минимум» (Шаг 5). Резервы и выдачу использует модуль «Заказы» (Шаг 6). */
@Module({ controllers: [StockController], providers: [StockService], exports: [StockService] })
export class StockModule {}
