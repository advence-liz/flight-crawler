import { BadRequestException, Body, Controller, Get, Injectable, Patch, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { z } from 'zod/v4';
import { AdminGuard } from '../../admin.guard';
import { FlightMcpQuota } from './flight-mcp-quota';

const patchSchema = z.object({ tracing: z.boolean().optional(), prompt: z.boolean().optional(),
  chat: z.boolean().optional(), dailyMessages: z.number().int().min(0).max(100).optional() }).strict()
  .refine(value => Object.keys(value).length > 0);
export type TripSwitches = { tracing: boolean; prompt: boolean; chat: boolean; dailyMessages: number };
const OFF: TripSwitches = { tracing: false, prompt: false, chat: false, dailyMessages: 0 };
export const LANGFUSE_JAPAN = 'https://jp.cloud.langfuse.com';

export function langfuseConfig() {
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = process.env.LANGFUSE_SECRET_KEY?.trim();
  const baseUrl = process.env.LANGFUSE_BASE_URL?.trim().replace(/\/+$/, '') || LANGFUSE_JAPAN;
  return publicKey && secretKey && baseUrl === LANGFUSE_JAPAN ? { publicKey, secretKey, baseUrl } : undefined;
}

function initial(): TripSwitches {
  return { chat: true, dailyMessages: 10, tracing: process.env.TRIP_LANGFUSE_ENABLED === 'true', prompt: process.env.TRIP_LANGFUSE_PROMPT_ENABLED === 'true' };
}

@Injectable()
export class TripSettings {
  private cached?: { value: TripSwitches; expires: number };
  private loading?: Promise<TripSwitches>;
  private revision = 0;

  constructor(private readonly site: FlightMcpQuota) {}

  async read() {
    const stored = await this.site.readTripSettings();
    return { ...(stored ?? initial()), credentialsConfigured: Boolean(langfuseConfig()), source: stored ? 'database' : 'defaults' };
  }

  async update(input: unknown) {
    const data = patchSchema.safeParse(input);
    if (!data.success) throw new BadRequestException('请选择有效的 AI 开关');
    const credentialsConfigured = Boolean(langfuseConfig());
    if (!credentialsConfigured && (data.data.tracing || data.data.prompt)) {
      throw new ServiceUnavailableException('请先在后端配置 Langfuse Japan 凭证');
    }
    const saved = await this.site.saveTripSettings(data.data, initial());
    this.revision++;
    this.cached = undefined;
    this.loading = undefined;
    return { ...saved, credentialsConfigured, source: 'database' };
  }

  async runtime(): Promise<TripSwitches> {
    if (!process.env.FLIGHT_MCP_QUOTA_DATABASE_URL) return { ...initial(), tracing: false, prompt: false };
    if (this.cached && Date.now() < this.cached.expires) return this.cached.value;
    const revision = this.revision;
    if (this.loading) return this.loading;
    const request = this.site.readTripSettings().then(value => value ?? initial()).catch(() => OFF).then(value => {
      if (revision !== this.revision) return this.runtime();
      this.cached = { value, expires: Date.now() + 5000 };
      return value;
    });
    this.loading = request;
    try { return await request; } finally { if (this.loading === request) this.loading = undefined; }
  }
}

@Controller('admin/ai-settings')
@UseGuards(AdminGuard)
export class TripSettingsController {
  constructor(private readonly settings: TripSettings) {}

  @Get()
  read() { return this.settings.read(); }

  @Patch()
  update(@Body() input: unknown) { return this.settings.update(input); }
}
