import { HttpException, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ROOT_CONTEXT, SpanStatusCode, trace, type Span, type Tracer } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TripPromptReference } from './trip-chat-prompt';
import { langfuseConfig } from './trip-settings';

const OBS = 'langfuse.observation';
const TRACER = 'trip-chat';
type Usage = { input_tokens?: number; output_tokens?: number; total_tokens?: number };

// No auto-instrumentation: only attributes explicitly set here leave the app.
export function tripTelemetry(tracer?: Tracer) {
  const active = new AsyncLocalStorage<Span>();
  async function observe<T>(name: string, kind: string, run: (span?: Span) => Promise<T>): Promise<T> {
    const parent = active.getStore();
    if (!tracer || (!parent && kind !== 'agent')) return run();
    const span = tracer.startSpan(name, { attributes: { [`${OBS}.type`]: kind } },
      parent ? trace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT);
    try {
      return await active.run(span, () => run(span));
    } catch (error) {
      const value = error instanceof HttpException ? error.getStatus()
        : error && typeof error === 'object' && 'status' in error ? error.status : undefined;
      if (typeof value === 'number' && value >= 400 && value < 600) span.setAttribute('error.http_status', value);
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.setAttribute(`${OBS}.level`, 'ERROR');
      span.setAttribute(`${OBS}.status_message`, 'operation_failed');
      throw error;
    } finally {
      span.end();
    }
  }
  return {
    turn: <T>(run: () => Promise<T>) => observe('trip-chat', 'agent', run),
    search: <T>(run: () => Promise<T>) => observe('search_round_trips', 'tool', run),
    model: <T>(model: string, run: (report: (usage?: Usage) => void) => Promise<T>, prompt?: TripPromptReference) =>
      observe('model-attempt', 'generation', span => {
        // Only the known production model name; gateway configuration is not telemetry.
        if (model === 'deepseek-flash') span?.setAttribute(`${OBS}.model.name`, model);
        if (prompt) {
          span?.setAttribute(`${OBS}.prompt.name`, prompt.name);
          span?.setAttribute(`${OBS}.prompt.version`, prompt.version);
        }
        return run(value => {
          if (!span || !value) return;
          const usage: Record<string, number> = {};
          for (const [key, tokens] of [['input', value.input_tokens], ['output', value.output_tokens], ['total', value.total_tokens]] as const) {
            if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0) usage[key] = tokens;
          }
          if (Object.keys(usage).length) span.setAttribute(`${OBS}.usage_details`, JSON.stringify(usage));
        });
      }),
  };
}

@Injectable()
export class TripTelemetry implements OnModuleDestroy {
  private readonly provider?: BasicTracerProvider;
  readonly spans: ReturnType<typeof tripTelemetry>;

  constructor() {
    const config = langfuseConfig();
    if (config) {
      try {
        this.provider = new BasicTracerProvider({ spanProcessors: [new LangfuseSpanProcessor({
          ...config, timeout: 3, flushAt: 32, flushInterval: 5, mediaUploadEnabled: false,
          environment: process.env.NODE_ENV === 'production' ? 'production' : 'development',
          shouldExportSpan: ({ otelSpan }) => otelSpan.instrumentationScope.name === TRACER,
        })] });
      } catch {
        new Logger(TripTelemetry.name).warn('Langfuse disabled: could not initialize exporter');
      }
    }
    this.spans = tripTelemetry(this.provider?.getTracer(TRACER));
  }

  async onModuleDestroy() {
    await this.provider?.shutdown().catch(() => undefined);
  }
}
