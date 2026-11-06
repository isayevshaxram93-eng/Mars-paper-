import { Module } from '@nestjs/common';
import { CatalogController } from './catalog.controller';
import { CatalogService } from './catalog.service';

/** Модуль «Каталог и цены» (Шаг 4). Товары и форматы — основа для поступлений (шаг 5) и заказов (шаг 6). */
@Module({ controllers: [CatalogController], providers: [CatalogService], exports: [CatalogService] })
export class CatalogModule {}
