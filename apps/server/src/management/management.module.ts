import { Module } from '@nestjs/common';
import { DelegationService } from './delegation.service';
import { DelegationsController, RemindersController, ReportsController } from './management.controller';
import { RemindersService } from './reminders.service';
import { ReportsService } from './reports.service';

/** Модуль «Управление» (Шаг 9): временный заместитель, отчёты, долги, копии (docs/18). */
@Module({ controllers: [DelegationsController, ReportsController, RemindersController], providers: [DelegationService, ReportsService, RemindersService] })
export class ManagementModule {}
