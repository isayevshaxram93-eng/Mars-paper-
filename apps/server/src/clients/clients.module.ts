import { Module } from '@nestjs/common';
import { ClientDetailsService } from './client-details.service';
import { ClientRequestsService } from './client-requests.service';
import { ClientAccessController, ClientsController } from './clients.controller';
import { ClientsService } from './clients.service';

/** Модуль «Клиенты» (Шаг 3). Связь с будущими заказами — поле clients.last_purchase_at и ссылки на филиалы и водителей. */
@Module({
  controllers: [ClientsController, ClientAccessController],
  providers: [ClientsService, ClientDetailsService, ClientRequestsService],
  exports: [ClientsService],
})
export class ClientsModule {}
