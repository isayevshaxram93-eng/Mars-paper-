import { Module } from '@nestjs/common';
import { FinanceController } from './finance.controller';
import { FinanceService } from './finance.service';

/** Модуль «Финансы» (Шаг 8): оплаты, аванс, зачёт, возвраты, лимиты. Сведение денег использует модуль «Заказы». */
@Module({ controllers: [FinanceController], providers: [FinanceService], exports: [FinanceService] })
export class FinanceModule {}
