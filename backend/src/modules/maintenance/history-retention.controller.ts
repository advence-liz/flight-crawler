import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod/v4';
import { AdminGuard } from '../../admin.guard';
import { SiteAuthService } from '../route/site-auth.service';
import { HistoryRetentionService } from './history-retention.service';
const command = z.strictObject({ mode: z.enum(['preview', 'apply']), confirm: z.literal('expire-history').optional() })
  .refine(value => value.mode === 'preview' || value.confirm === 'expire-history');
@Controller('admin/history-retention')
@UseGuards(AdminGuard)
export class HistoryRetentionController {
  constructor(private readonly retention: HistoryRetentionService, private readonly auth: SiteAuthService) {}
  @Get()
  status() { return this.retention.status(); }
  @Post()
  @HttpCode(200)
  cleanup(@Req() request: Request, @Body() body: unknown) {
    const parsed = command.safeParse(body);
    if (!parsed.success) throw new BadRequestException('请先预览，并明确确认超过 90 天的聊天记录将不可恢复');
    return this.retention.cleanup(parsed.data.mode === 'preview', async () => {
      if (!(await this.auth.user(request, true)).isAdmin) throw new ForbiddenException('此账号没有管理员权限');
    });
  }
}
