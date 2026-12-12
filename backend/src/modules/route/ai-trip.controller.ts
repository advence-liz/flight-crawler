import { BadRequestException, Body, Controller, Delete, Get, Header, HttpCode, HttpException, Param, Patch, Post, Query, Req, Res, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod/v4';
import { dailyLimitNanoCny } from './trip-ai-pricing';
import { FlightMcpQuota } from './flight-mcp-quota';
import { SiteAuthService } from './site-auth.service';
import { AdminGuard } from '../../admin.guard';
import { AiTripService } from './ai-trip.service';
import { DeepSeekTripModel } from './deepseek-trip-model';
import { TripAgentService } from './trip-agent.service';
import { TripConversationService } from './trip-conversation.service';
import { TripSettings } from './trip-settings';
import { TripSseWriter } from './trip-stream';

@Controller('routes/ai-trip')
export class AiTripController {
  constructor(
    private readonly service: AiTripService,
    private readonly model: DeepSeekTripModel,
    private readonly agent: TripAgentService,
    private readonly auth: SiteAuthService,
    private readonly access: FlightMcpQuota,
    private readonly conversation: TripConversationService,
    private readonly settings: TripSettings,
  ) {}

  private async reserveChat(id: string, isAdmin: boolean) {
    const { chat, dailyMessages } = await this.settings.runtime();
    if (!chat || !this.model.enabled()) throw new ServiceUnavailableException('行程助手未启用');
    if (!isAdmin && (dailyMessages === 0 || !await this.access.reserveChat(id, dailyMessages))) {
      throw new HttpException('今日行程助手额度已用完，北京时间零点重置。', 429);
    }
  }

  @Get('conversation')
  @Header('Cache-Control', 'no-store')
  async getConversation(@Req() req: Request, @Query() query: Record<string, unknown>) {
    const { id } = await this.auth.user(req);
    return this.conversation.page(id, query);
  }

  @Get('conversations')
  @Header('Cache-Control', 'no-store')
  async getConversations(@Req() req: Request, @Query() query: Record<string, unknown>) {
    const { id } = await this.auth.user(req);
    const { offset = 0, ...filter } = query;
    return this.conversation.sessions(id, offset, filter);
  }

  @Patch('conversations/:sessionId')
  @Header('Cache-Control', 'no-store')
  async updateConversation(@Req() req: Request, @Param('sessionId') sessionId: string, @Body() input: unknown) {
    const { id } = await this.auth.user(req, true);
    return this.conversation.updateSession(id, sessionId, input);
  }

  @Post('conversations/:sessionId/resume')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async resumeConversation(@Req() req: Request, @Param('sessionId') sessionId: string) {
    const { id } = await this.auth.user(req, true);
    return this.conversation.resume(id, sessionId);
  }

  @Get('conversations/:sessionId/plans')
  @Header('Cache-Control', 'no-store')
  async getPlans(@Req() req: Request, @Param('sessionId') sessionId: string, @Query('offset') offset?: string) {
    const { id } = await this.auth.user(req);
    return this.conversation.plans(id, sessionId, offset ?? 0);
  }

  @Post('conversations/:sessionId/plans')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async savePlan(@Req() req: Request, @Param('sessionId') sessionId: string, @Body() input: unknown) {
    const { id } = await this.auth.user(req, true);
    return this.conversation.savePlan(id, sessionId, input);
  }

  @Patch('conversations/:sessionId/plans/:planId')
  @Header('Cache-Control', 'no-store')
  async updatePlan(@Req() req: Request, @Param('sessionId') sessionId: string, @Param('planId') planId: string, @Body() input: unknown) {
    const { id } = await this.auth.user(req, true);
    return this.conversation.updatePlan(id, sessionId, planId, input);
  }

  @Post('conversation')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async sendConversation(@Req() req: Request, @Body() input: unknown) {
    const { id, isAdmin } = await this.auth.user(req, true);
    const result = await this.conversation.sendMessage(id, input, () => this.reserveChat(id, isAdmin));
    return { ...result.turn, sessionId: result.sessionId };
  }

  @Post('conversation/stream')
  @HttpCode(200)
  async streamConversation(@Req() req: Request, @Body() input: unknown, @Res() response: Response) {
    const { id, isAdmin } = await this.auth.user(req, true);
    // Unsupported transport is a pre-accept response: safe same-ID JSON fallback.
    if (!this.model.streamingEnabled()) throw new HttpException('流式行程助手未启用', 501);
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-store, no-transform');
    response.setHeader('X-Accel-Buffering', 'no');
    const writer = new TripSseWriter(response);
    response.flushHeaders();
    try {
      const result = await this.conversation.sendMessage(id, input, () => this.reserveChat(id, isAdmin), writer.emit);
      // Checkpoint, personal memory, and archive are committed before result.
      writer.emit({ type: 'result', reply: result.turn.reply, sessionId: result.sessionId });
    } catch (error) {
      // Never expose raw provider, storage, credentials, or account errors.
      writer.emit({ type: 'error', message: error instanceof HttpException ? error.message : '行程助手暂时无法回答，请稍后重试' });
    } finally { writer.finish(); }
  }

  @Delete('conversation')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  async resetConversation(@Req() req: Request) {
    const { id } = await this.auth.user(req, true);
    await this.conversation.reset(id);
  }

  @Post('chat')
  @HttpCode(200)
  async chat(@Req() req: Request, @Body() input: unknown) {
    const { id, isAdmin } = await this.auth.user(req, true);
    await this.reserveChat(id, isAdmin);
    return this.agent.chat(input);
  }

  @Post('lab-chat')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async labChat(@Req() req: Request, @Body() input: unknown) {
    const { id, isAdmin } = await this.auth.user(req, true);
    await this.reserveChat(id, isAdmin);
    return this.agent.chatForLab(input);
  }

  @Get('status')
  async status() {
    const enabled = this.model.enabled() && (await this.settings.runtime()).chat;
    return { enabled, chatEnabled: enabled, streamingEnabled: enabled && this.model.streamingEnabled() };
  }

  @UseGuards(AdminGuard)
  @Post('interpret')
  @HttpCode(200)
  interpret(@Body() input: unknown) {
    return this.service.interpret(input);
  }

  @UseGuards(AdminGuard)
  @Get('costs')
  @Header('Cache-Control', 'no-store')
  costs() { return this.model.costs(); }

  @UseGuards(AdminGuard)
  @Get('usage')
  usage() {
    return this.model.usage();
  }

  @UseGuards(AdminGuard)
  @Patch('usage')
  @HttpCode(204)
  async setDailyBudget(@Body() input: unknown) {
    const parsed = z.object({ dailyLimitCny: z.string() }).strict().safeParse(input);
    if (!parsed.success) throw new BadRequestException('请输入有效的人民币金额，最多两位小数');
    let amount: number;
    try { amount = dailyLimitNanoCny(parsed.data.dailyLimitCny); }
    catch { throw new BadRequestException('请输入有效的人民币金额，最多两位小数'); }
    await this.model.setDailyLimit(amount);
  }

  @UseGuards(AdminGuard)
  @Post('search')
  @HttpCode(200)
  search(@Body() input: unknown) {
    if (!this.model.searchEnabled()) throw new ServiceUnavailableException('AI 行程规划未启用');
    return this.service.search(input);
  }
}
