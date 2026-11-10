import { Global, Module } from '@nestjs/common';
import { PdfService } from './pdf.service';

/** Печатные формы и PDF (Шаг 9): накладные, счета, отчёты, прайс-лист. */
@Global()
@Module({ providers: [PdfService], exports: [PdfService] })
export class DocumentsModule {}
