import { Module } from '@nestjs/common';
import { DelegationService } from './delegation.service';
import { BackupsController, DelegationsController, PriceListController, RemindersController, ReportsController } from './management.controller';
import { BackupsService } from './backups.service';
import { PriceListService } from './pricelist.service';
import { CatalogModule } from '../catalog/catalog.module';
import { RemindersService } from './reminders.service';
import { ReportsService } from './reports.service';

/** Модуль «Управление» (Шаг 9): временный заместитель, отчёты, долги, копии (docs/18). */
@Module({
  imports: [CatalogModule],
  controllers: [DelegationsController, ReportsController, RemindersController, BackupsController, PriceListController],
  providers: [DelegationService, ReportsService, RemindersService, BackupsService, PriceListService],
})
export class ManagementModule {}
