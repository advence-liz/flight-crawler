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
import { FeatureUsageService } from '../usage/feature-usage.service';
import {
  GUEST_DAILY_MESSAGES, GUEST_IP_DAILY_MESSAGES, assertGuestOrigin, guestConfig, guestIpHash, guestOwner, resolveGuest,
} from './trip-guest';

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
    private readonly featureUsage: FeatureUsageService,
  ) {}

  /** 记录 AI 对话发起（尽力而为，不阻断请求） */
  private recordChat(entry: string) {
    void this.featureUsage.record('ai_chat', entry);
  }

  private async reserveChat(id: string, isAdmin: boolean) {
    const { chat, dailyMessages } = await this.settings.runtime();
    if (!chat || !this.model.enabled()) throw new ServiceUnavailableException('行程助手未启用');
    if (!isAdmin && (dailyMessages === 0 || !await this.access.reserveChat(id, dailyMessages))) {
      throw new HttpException('今日行程助手额度已用完，北京时间零点重置。', 429);
    }
  }

  private async requireChatEnabled() {
    const { chat } = await this.settings.runtime();
    if (!chat || !this.model.enabled()) throw new ServiceUnavailableException('行程助手未启用');
  }

  private guestIdentity(req: Request, response?: Response, write = false) {
    const guest = resolveGuest(req);
    if (write) assertGuestOrigin(req, guest.config);
    if (response && guest.cookie) response.setHeader('Set-Cookie', guest.cookie);
    return guest.id;
  }

  private guestInFlight = 0;

  private async guestSlot<T>(run: () => Promise<T>): Promise<T> {
    if (this.guestInFlight >= 1) throw new HttpException('游客体验正在忙，请稍后重试。', 429);
    this.guestInFlight++;
    try { return await run(); } finally { this.guestInFlight--; }
  }

  private async reserveGuest(guestId: string, req: Request) {
    await this.requireChatEnabled();
    const config = guestConfig();
    if (!config) throw new ServiceUnavailableException('游客体验未启用');
    const result = await this.access.reserveGuestChat(guestId, guestIpHash(req, config), GUEST_DAILY_MESSAGES, GUEST_IP_DAILY_MESSAGES);
    if (result === 'guest_quota') {
      throw new HttpException(`游客今日 ${GUEST_DAILY_MESSAGES} 次体验额度已用完，请明天再试或登录后继续。`, 429);
    }
    if (result === 'ip_quota') {
      throw new HttpException('当前网络今日游客体验次数已用完，请明天再试或登录后继续。', 429);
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
    this.recordChat('conversation');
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
    this.recordChat('conversation');
    await this.streamMessage(id, input, () => this.reserveChat(id, isAdmin), response, false);
  }

  private async streamMessage(owner: string, input: unknown, reserve: () => Promise<void>, response: Response, guest: boolean) {
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-store, no-transform');
    response.setHeader('X-Accel-Buffering', 'no');
    const writer = new TripSseWriter(response, 2 * 1024 * 1024);
    response.flushHeaders();
    let terminal = false;
    try {
      await this.conversation.sendMessage(owner, input, reserve, undefined, frame => {
        terminal ||= frame.event.type === 'result' || frame.event.type === 'error';
        writer.emit(frame);
      }, guest);
    } catch {
      // This is a transport notice, NOT a fabricated journal event/cursor.
      if (!terminal) writer.emit({ code: 'STREAM_UNAVAILABLE', message: '回复恢复暂不可用，请查看会话历史；不要重复发送问题' });
    } finally { writer.finish(); }
  }

  @Get('guest/conversation')
  @Header('Cache-Control', 'no-store')
  async guestConversation(@Req() req: Request, @Res({ passthrough: true }) response: Response) {
    const guestId = this.guestIdentity(req, response);
    return this.conversation.page(guestOwner(guestId), {});
  }

  @Post('guest/conversation')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async guestSend(@Req() req: Request, @Body() input: unknown, @Res({ passthrough: true }) response: Response) {
    const guestId = this.guestIdentity(req, response, true);
    this.recordChat('guest');
    return this.guestSlot(async () => {
      const result = await this.conversation.sendMessage(guestOwner(guestId), input,
        () => this.reserveGuest(guestId, req), undefined, undefined, true);
      return { ...result.turn, sessionId: result.sessionId };
    });
  }

  @Post('guest/conversation/stream')
  @HttpCode(200)
  async guestStream(@Req() req: Request, @Body() input: unknown, @Res() response: Response) {
    const guestId = this.guestIdentity(req, response, true);
    this.recordChat('guest');
    await this.guestSlot(async () => {
      await this.requireChatEnabled();
      if (!this.model.streamingEnabled()) throw new HttpException('流式行程助手未启用', 501);
      await this.streamMessage(guestOwner(guestId), input, () => this.reserveGuest(guestId, req), response, true);
    });
  }

  @Get('conversation/requests/:requestId/stream')
  async replayConversation(@Req() req: Request, @Param('requestId') requestId: string,
    @Query() query: Record<string, unknown>, @Res() response: Response) {
    const { id } = await this.auth.user(req);
    await this.serveReplay(id, requestId, query, response);
  }

  @Get('guest/conversation/requests/:requestId/stream')
  async guestReplayConversation(@Req() req: Request, @Param('requestId') requestId: string,
    @Query() query: Record<string, unknown>, @Res() response: Response) {
    const guestId = this.guestIdentity(req, response);
    await this.serveReplay(guestOwner(guestId), requestId, query, response);
  }

  private async serveReplay(owner: string, requestId: string, query: Record<string, unknown>, response: Response) {
    const parsed = z.object({ after: z.coerce.number().int().min(0).max(2000).default(0), sessionId: z.uuid().optional() }).strict().safeParse(query);
    if (!parsed.success) throw new BadRequestException('无效的回复恢复参数');
    const active = [...this.streamReaders.values()].reduce((sum, count) => sum + count, 0);
    if (active >= 24 || (this.streamReaders.get(owner) ?? 0) >= 4) throw new HttpException('回复恢复正在忙，请稍后重试', 429);
    this.streamReaders.set(owner, (this.streamReaders.get(owner) ?? 0) + 1);
    let writer: TripSseWriter | undefined;
    const cancel = new AbortController();
    const close = () => cancel.abort();
    response.on('close', close);
    response.on('error', close);
    const deadline = setTimeout(close, 59_000);
    deadline.unref();
    try {
      let page = await this.conversation.streamPage(owner, requestId, parsed.data.sessionId, parsed.data.after);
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
        page = await this.conversation.streamPage(owner, requestId, page.sessionId, after);
      }
      if (!page.terminal && !writer.disconnected) writer.emit({ code: 'STREAM_UNAVAILABLE', message: '回复尚未结束，请恢复已有回复或查看会话历史；不要重复发送问题' });
    } catch (error) {
      if (!writer) throw error;
      writer.emit({ code: 'STREAM_UNAVAILABLE', message: '回复恢复暂不可用，请查看会话历史；不要重复发送问题' });
    } finally {
      clearTimeout(deadline);
      response.off('close', close); response.off('error', close);
      writer?.finish();
      const remaining = (this.streamReaders.get(owner) ?? 1) - 1;
      if (remaining) this.streamReaders.set(owner, remaining); else this.streamReaders.delete(owner);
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
    this.recordChat('chat');
    return this.agent.chat(input);
  }

  @Post('lab-chat')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async labChat(@Req() req: Request, @Body() input: unknown) {
    const { id, isAdmin } = await this.auth.user(req, true);
    await this.reserveChat(id, isAdmin);
    this.recordChat('lab');
    return this.agent.chatForLab(input);
  }

  @Get('status')
  @Header('Cache-Control', 'no-store')
  async status() {
    const enabled = this.model.enabled() && (await this.settings.runtime()).chat;
    const guestEnabled = enabled && Boolean(guestConfig());
    return { enabled, chatEnabled: enabled, streamingEnabled: enabled && this.model.streamingEnabled(),
      guestEnabled, guestDailyMessages: guestEnabled ? GUEST_DAILY_MESSAGES : 0 };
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
