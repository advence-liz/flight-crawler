import { BadGatewayException, GatewayTimeoutException, HttpException, HttpStatus, Injectable, Logger, OnApplicationBootstrap, ServiceUnavailableException } from '@nestjs/common';
import OpenAI from 'openai';
import { ChatOpenAI } from '@langchain/openai';
import type { AIMessageChunk, BaseMessage } from '@langchain/core/messages';
import { tripIntentPrompt } from './ai-trip-intent';
import { TripAiBudget } from './trip-ai-budget';
import { TripTelemetry } from './trip-telemetry';
import type { TripPromptReference } from './trip-chat-prompt';
import { BUDGET_MODEL, MAX_OUTPUT_TOKENS } from './trip-ai-pricing';

const OFFICIAL_URL = 'https://api.deepseek.com';
type Target = { baseURL: string; model: string; apiKey: string; databaseUrl?: string };

@Injectable()
export class DeepSeekTripModel implements OnApplicationBootstrap {
  private readonly logger = new Logger(DeepSeekTripModel.name);
  private inFlight = 0;

  constructor(private readonly budget: TripAiBudget, private readonly telemetry?: TripTelemetry) {}

  onApplicationBootstrap() {
    const databaseUrl = this.target()?.databaseUrl;
    // Check the deployed credentials and schema once without blocking flight
    // traffic or making a paid model call. On failure, normal requests can retry.
    if (process.env.RENDER && databaseUrl) void this.budget.probe(databaseUrl);
  }

  searchEnabled(): boolean {
    return process.env.TRIP_AI_ENABLED === 'true' && Boolean(process.env.DEEPSEEK_API_KEY)
      && (process.env.NODE_ENV === 'development' || process.env.SITE_AUTH_ENABLED === 'true');
  }

  private target(): Target | undefined {
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (!this.searchEnabled() || !apiKey) return;
    const baseURL = (process.env.DEEPSEEK_BASE_URL || OFFICIAL_URL).replace(/\/+$/, '');
    const model = process.env.DEEPSEEK_MODEL || BUDGET_MODEL;
    if (baseURL === OFFICIAL_URL || baseURL === `${OFFICIAL_URL}/v1`) {
      const databaseUrl = process.env.TRIP_AI_BUDGET_DATABASE_URL?.trim();
      return databaseUrl && model === BUDGET_MODEL ? { baseURL, model, apiKey, databaseUrl } : undefined;
    }
    // The separately authorized gateway is for local evaluation only. Its
    // tariff/usage is not interchangeable with official CNY pricing.
    if (process.env.RENDER || (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test')) return;
    if (!URL.canParse(baseURL)) return;
    const url = new URL(baseURL);
    if (['https:', 'http:'].includes(url.protocol) && url.hostname !== 'api.deepseek.com') {
      return { baseURL, model, apiKey };
    }
  }

  enabled(): boolean {
    return Boolean(this.target());
  }

  streamingEnabled(): boolean {
    return this.enabled() && process.env.TRIP_AI_STREAMING_ENABLED !== 'false';
  }

  private requireTarget() {
    const target = this.target();
    if (!target) throw new ServiceUnavailableException('AI 行程规划未启用');
    return target;
  }

  private budgetDatabase() {
    const databaseUrl = process.env.TRIP_AI_BUDGET_DATABASE_URL?.trim();
    if (!databaseUrl) {
      throw new ServiceUnavailableException('AI 额度账本尚未配置');
    }
    return databaseUrl;
  }

  usage() { return this.budget.summary(this.budgetDatabase()); }

  costs() { return this.budget.costs(this.budgetDatabase()); }

  withRegressionSource<T>(run: () => T): T { return this.budget.withSource('regression', run); }

  setDailyLimit(limitNanoCny: number) {
    return this.budget.setDailyLimit(this.budgetDatabase(), limitNanoCny);
  }

  async invokeChat(messages: BaseMessage[], tools: Parameters<ChatOpenAI['bindTools']>[0], signal: AbortSignal,
    prompt?: TripPromptReference, onDelta?: (delta: string) => void) {
    const { baseURL, model, apiKey, databaseUrl } = this.requireTarget();
    let emittedText = false;
    // Each actual HTTP attempt gets its own ticket; disable SDK retries.
    const attempt = () => {
      let usage: unknown;
      const client = new ChatOpenAI({
        apiKey, model, useResponsesApi: false, maxRetries: 0, streamUsage: true,
        timeout: 45_000, maxTokens: MAX_OUTPUT_TOKENS,
        modelKwargs: { thinking: { type: 'disabled' } },
        configuration: { baseURL, fetch: async (url, init) => {
          const response = await fetch(url, init);
          // Normalized token totals omit DeepSeek's cache pricing fields.
          if (!onDelta && databaseUrl && response.ok) usage = (await response.clone().json().catch(() => null))?.usage;
          return response;
        } },
      }).bindTools(tools);
      const invoke = async () => {
        if (!onDelta) return client.invoke(messages, { signal });
        let complete: AIMessageChunk | undefined;
        const stream = await client.stream(messages, { signal });
        for await (const chunk of stream) {
          signal.throwIfAborted();
          complete = complete ? complete.concat(chunk) : chunk;
          // The pinned LangChain adapter emits a final metadata chunk with RAW
          // DeepSeek usage (including cache hit/miss), not just normalized totals.
          if (chunk.response_metadata.usage) usage = chunk.response_metadata.usage;
          if (chunk.text) { emittedText = true; onDelta(chunk.text); }
        }
        signal.throwIfAborted();
        if (!complete) throw new BadGatewayException('DeepSeek 没有返回完整回复，请重试');
        return complete;
      };
      const send = () => this.telemetry ? this.telemetry.spans.model(model, async report => {
        const response = await invoke();
        report(response.usage_metadata, { text: response.text,
          toolCalls: (response.tool_calls ?? []).map(({ name, args }) => ({ tool: name, args })) });
        return response;
      }, prompt, messages.map(message => ({ role: message.getType() === 'human' ? 'user' : message.getType() === 'ai' ? 'assistant' : message.getType(),
        content: message.content }))) : invoke();
      return databaseUrl ? this.budget.run(databaseUrl, 'chat', send, () => usage, signal) : send();
    };
    try {
      return await attempt();
    } catch (error) {
      if (emittedText || signal.aborted || error instanceof HttpException || !(error instanceof Error)) throw error;
      const status = 'status' in error && typeof error.status === 'number' ? error.status : undefined;
      if (status === 408 || status === 409 || status === 429 || (status !== undefined && status >= 500)
        || error.name === 'APIConnectionError' || error.name === 'APIConnectionTimeoutError') return attempt();
      throw error;
    }
  }

  async parse(text: string, now: string): Promise<unknown> {
    const { baseURL, model, apiKey, databaseUrl } = this.requireTarget();
    if (this.inFlight >= 2) throw new HttpException('AI 行程规划正在忙，请稍后重试', HttpStatus.TOO_MANY_REQUESTS);
    this.inFlight++;
    try {
      const client = new OpenAI({ apiKey, baseURL, timeout: 45_000, maxRetries: 0 });
      // DeepSeek extension to the OpenAI-compatible request.
      const params = {
        model,
        messages: [{ role: 'system', content: tripIntentPrompt(now) }, { role: 'user', content: text }],
        response_format: { type: 'json_object' },
        thinking: { type: 'disabled' },
        max_tokens: MAX_OUTPUT_TOKENS,
      } as const;
      const send = () => client.chat.completions.create({ ...params, messages: [...params.messages] });
      const response = databaseUrl ? await this.budget.run(databaseUrl, 'interpret', send, result => result.usage) : await send();
      const choice = response.choices[0];
      if (choice?.finish_reason !== 'stop' || !choice.message.content?.trim()) {
        throw new BadGatewayException('DeepSeek 没有返回完整条件，请重试');
      }
      return JSON.parse(choice.message.content) as unknown;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof OpenAI.APIConnectionTimeoutError) throw new GatewayTimeoutException('DeepSeek 响应超时，请重试');
      // Never log the user prompt, credentials, or provider response body.
      if (error instanceof OpenAI.APIError) this.logger.warn(`DeepSeek request failed: HTTP ${error.status ?? 'unavailable'}`);
      throw new BadGatewayException('DeepSeek 暂时无法解析行程，请重试或使用普通查询');
    } finally {
      this.inFlight--;
    }
  }
}
