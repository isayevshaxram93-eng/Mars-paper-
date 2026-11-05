import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuditController } from '../audit/audit.controller';
import { AuditService } from '../audit/audit.service';
import { StaffController } from '../staff/staff.controller';
import { StaffService } from '../staff/staff.service';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';

/**
 * Модуль «Доступ» (Шаг 2): вход, сеансы, сотрудники, журнал.
 * Проверка доступа подключена ко всем адресам программы сразу.
 */
@Global()
@Module({
  controllers: [AuthController, StaffController, AuditController],
  providers: [AuthService, StaffService, AuditService, { provide: APP_GUARD, useClass: AuthGuard }],
  exports: [AuthService, AuditService],
})
export class AuthModule {}
