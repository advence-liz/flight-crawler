import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod/v4';
import { AdminGuard } from '../../admin.guard';
import { SiteAuthService } from '../route/site-auth.service';
import { DatabaseBudgetService } from './database-budget.service';

const command = z.strictObject({ mode: z.enum(['preview', 'apply']), confirm: z.literal('prune-checkpoints').optional() })
  .refine(value => value.mode !== 'apply' || value.confirm === 'prune-checkpoints');
@Controller('admin/database-budget')
@UseGuards(AdminGuard)
export class DatabaseBudgetController {
  constructor(private readonly budget: DatabaseBudgetService, private readonly auth: SiteAuthService) {}

  @Get()
  status() { return this.budget.status(); }

  @Post('checkpoints')
  @HttpCode(200)
  cleanup(@Req() request: Request, @Body() body: unknown) {
    const parsed = command.safeParse(body);
    if (!parsed.success) throw new BadRequestException('请先预览，并明确确认 checkpoint 清理');
    return this.budget.cleanup(parsed.data.mode === 'preview', async () => {
      if (!(await this.auth.user(request, true)).isAdmin) throw new ForbiddenException('此账号没有管理员权限');
    });
  }
}
