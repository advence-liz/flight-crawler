import { Body, Controller, ForbiddenException, Get, Header, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { AdminGuard } from '../../admin.guard';
import { ANALYTICS_PATHS, AnalyticsService } from './analytics.service';

export class PageviewDto {
  @IsUUID('4') eventId!: string;
  @IsUUID('4') visitorId!: string;
  @IsIn(ANALYTICS_PATHS) path!: string;
  @IsOptional() @IsString() @MaxLength(253)
  @Matches(/^(?:|(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)$/)
  referrer?: string;
}

export class SummaryDto {
  @IsOptional() @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) startDate?: string;
  @IsOptional() @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) endDate?: string;
}

@Controller('analytics')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Post('pageview') @HttpCode(204) @Header('Cache-Control', 'no-store')
  async pageview(@Body() event: PageviewDto, @Req() req: Request) {
    const configured = (process.env.ANALYTICS_ORIGIN || process.env.SITE_AUTH_ORIGIN)?.trim();
    const origin = configured && URL.canParse(configured) ? new URL(configured) : undefined;
    if (!origin || configured !== origin.origin || origin.protocol !== 'https:' || req.headers.origin !== configured) {
      throw new ForbiddenException('请求来源无效');
    }
    if (req.headers.dnt === '1') return;
    await this.analytics.record(event);
  }

  @Get('summary') @UseGuards(AdminGuard) @Header('Cache-Control', 'no-store')
  summary(@Query() query: SummaryDto) { return this.analytics.summary(query.startDate, query.endDate); }
}
