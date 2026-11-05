import { Controller, Get, Query, Res } from '@nestjs/common';
import type { AuditEntry } from '@mars/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { RequirePermission } from '../auth/auth.decorators';
import { parseBody } from '../common/errors';
import { AuditService } from './audit.service';

const ListQuery = z.object({
  before: z.string().regex(/^\d{1,19}$/).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  objectId: z.string().max(64).optional(),
});

/** Журнал действий — только владелец (ТЗ 1.1, раздел 8: «Журнал, копии»). Только чтение. */
@Controller('audit')
@RequirePermission('journal.view')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  async list(@Query() query: unknown, @Res({ passthrough: true }) res: Response): Promise<AuditEntry[]> {
    res.setHeader('Cache-Control', 'no-store');
    return this.audit.list(parseBody(ListQuery, query));
  }
}
