import { Module } from '@nestjs/common';
import { DelegationService } from './delegation.service';
import { DelegationsController } from './management.controller';

/** Модуль «Управление» (Шаг 9): временный заместитель, отчёты, долги, копии (docs/18). */
@Module({ controllers: [DelegationsController], providers: [DelegationService] })
export class ManagementModule {}
