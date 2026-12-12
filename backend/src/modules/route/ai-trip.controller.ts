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

  private readonly streamReaders = new Map<string, number>();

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
    const writer = new TripSseWriter(response, 2 * 1024 * 1024);
    response.flushHeaders();
    let terminal = false;
    try {
      await this.conversation.sendMessage(id, input, () => this.reserveChat(id, isAdmin), undefined, frame => {
        terminal ||= frame.event.type === 'result' || frame.event.type === 'error';
        writer.emit(frame);
      });
    } catch {
      // This is a transport notice, NOT a fabricated journal event/cursor.
      if (!terminal) writer.emit({ code: 'STREAM_UNAVAILABLE', message: '回复恢复暂不可用，请查看会话历史；不要重复发送问题' });
    } finally { writer.finish(); }
  }

  @Get('conversation/requests/:requestId/stream')
  async replayConversation(@Req() req: Request, @Param('requestId') requestId: string,
    @Query() query: Record<string, unknown>, @Res() response: Response) {
    const { id } = await this.auth.user(req);
    const parsed = z.object({ after: z.coerce.number().int().min(0).max(2000).default(0), sessionId: z.uuid().optional() }).strict().safeParse(query);
    if (!parsed.success) throw new BadRequestException('无效的回复恢复参数');
    const active = [...this.streamReaders.values()].reduce((sum, count) => sum + count, 0);
    if (active >= 24 || (this.streamReaders.get(id) ?? 0) >= 4) throw new HttpException('回复恢复正在忙，请稍后重试', 429);
    this.streamReaders.set(id, (this.streamReaders.get(id) ?? 0) + 1);
    let writer: TripSseWriter | undefined;
    const cancel = new AbortController();
    const close = () => cancel.abort();
    response.on('close', close);
    response.on('error', close);
    const deadline = setTimeout(close, 59_000);
    deadline.unref();
    try {
      let page = await this.conversation.streamPage(id, requestId, parsed.data.sessionId, parsed.data.after);
      response.status(200);
      response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      response.setHeader('Cache-Control', 'no-cache, no-store, no-transform');
      response.setHeader('X-Accel-Buffering', 'no');
      writer = new TripSseWriter(response, 2 * 1024 * 1024);
      response.flushHeaders();
      let after = parsed.data.after;
      while (!cancel.signal.aborted && !writer.disconnected) {
        for (const frame of page.events) { writer.emit(frame); after = frame.id; }
        if (page.terminal) break;
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); cancel.signal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, 1000);
          cancel.signal.addEventListener('abort', done, { once: true });
          if (cancel.signal.aborted) done();
        });
        if (cancel.signal.aborted || writer.disconnected) break;
        // Pinned actual session prevents a same-ID request in a new session
        // from entering this reader. No checkpoint repairs or paid work.
        page = await this.conversation.streamPage(id, requestId, page.sessionId, after);
      }
      if (!page.terminal && !writer.disconnected) writer.emit({ code: 'STREAM_UNAVAILABLE', message: '回复尚未结束，请恢复已有回复或查看会话历史；不要重复发送问题' });
    } catch (error) {
      if (!writer) throw error;
      writer.emit({ code: 'STREAM_UNAVAILABLE', message: '回复恢复暂不可用，请查看会话历史；不要重复发送问题' });
    } finally {
      clearTimeout(deadline);
      response.off('close', close); response.off('error', close);
      writer?.finish();
      const remaining = (this.streamReaders.get(id) ?? 1) - 1;
      if (remaining) this.streamReaders.set(id, remaining); else this.streamReaders.delete(id);
    }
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
