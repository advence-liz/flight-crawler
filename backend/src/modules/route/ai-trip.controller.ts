import { BadRequestException, Body, Controller, Delete, Get, Header, HttpCode, HttpException, Patch, Post, Req, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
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
  async getConversation(@Req() req: Request) {
    const { id } = await this.auth.user(req);
    return this.conversation.read(id);
  }

  @Post('conversation')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async sendConversation(@Req() req: Request, @Body() input: unknown) {
    const { id, isAdmin } = await this.auth.user(req, true);
    return this.conversation.send(id, input, () => this.reserveChat(id, isAdmin));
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
    return { enabled, chatEnabled: enabled };
  }

  @UseGuards(AdminGuard)
  @Post('interpret')
  @HttpCode(200)
  interpret(@Body() input: unknown) {
    return this.service.interpret(input);
  }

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
