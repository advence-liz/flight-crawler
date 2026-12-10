import { HttpException, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ROOT_CONTEXT, SpanStatusCode, trace, type Span, type Tracer } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TripPromptReference } from './trip-chat-prompt';
import { langfuseConfig } from './trip-settings';
import { diagnosticJson, maskTripData } from './trip-diagnostics';

const OBS = 'langfuse.observation';
const TRACER = 'trip-chat';
type Usage = { input_tokens?: number; output_tokens?: number; total_tokens?: number };

export type TripTrace = { sessionId: string; turn?: number };
type Phase = 'validation' | 'prompt' | 'model' | 'tool_validation' | 'search' | 'response';
type Outcome = 'assistant_reply' | 'matches' | 'no_matches' | 'outside_coverage' | 'invalid_criteria' | 'failed';
type Coverage = 'none' | 'partial' | 'full';
type ClarificationReason = 'missing_origin' | 'missing_start_date' | 'missing_end_date' | 'unsupported_constraints' | 'search_validation';
type DiagnosticMessage = { role: string; content: unknown };
type ModelReply = { text: string; toolCalls: { tool: string; args: Record<string, unknown> }[] };
type Summary = { outcome?: Outcome; modelAttempts: number; coverage?: Coverage; resultCount?: number;
  failureStage?: Phase; promptSource?: 'builtin' | 'remote' | 'fallback'; promptVersion?: number;
  reply?: string; proposedCriteria?: unknown; clarificationReason?: ClarificationReason };
type Scope = { span: Span; kind: string; sessionId?: string; turn?: number; summary: Summary; phase: { current: Phase } };

// Sanitize before creating attributes, not only in the Langfuse exporter.
export function tripTelemetry(tracer?: Tracer) {
  const active = new AsyncLocalStorage<Scope>();
  async function observe<T>(name: string, kind: string, run: (span?: Span) => Promise<T>, context?: TripTrace): Promise<T> {
    const parent = active.getStore();
    if (!tracer || (!parent && kind !== 'agent')) return run();
    const sessionId = parent?.sessionId ?? context?.sessionId;
    const span = tracer.startSpan(name, { attributes: { [`${OBS}.type`]: kind, ...(sessionId && { 'session.id': sessionId }) } },
      parent ? trace.setSpan(ROOT_CONTEXT, parent.span) : ROOT_CONTEXT);
    const summary = parent?.summary ?? { modelAttempts: 0 };
    const phase = parent?.phase ?? { current: 'validation' as Phase };
    if (kind === 'generation') summary.modelAttempts++;
    if (kind === 'agent') span.setAttribute(`${OBS}.input`, JSON.stringify({
      entry: sessionId ? 'website_conversation' : 'legacy_chat', turn: context?.turn,
    }));
    try {
      return await active.run({ span, kind, sessionId, turn: context?.turn, summary, phase }, () => run(span));
    } catch (error) {
      if (kind === 'agent') { summary.outcome = 'failed'; summary.failureStage = phase.current; }
      const value = error instanceof HttpException ? error.getStatus()
        : error && typeof error === 'object' && 'status' in error ? error.status : undefined;
      if (typeof value === 'number' && value >= 400 && value < 600) span.setAttribute('error.http_status', value);
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.setAttribute(`${OBS}.level`, 'ERROR');
      span.setAttribute(`${OBS}.status_message`, 'operation_failed');
      throw error;
    } finally {
      if (kind === 'agent') {
        span.setAttribute(`${OBS}.output`, diagnosticJson(summary));
        if (summary.outcome) span.setAttribute(`${OBS}.metadata.outcome`, summary.outcome);
        if (summary.failureStage) span.setAttribute(`${OBS}.metadata.failureStage`, summary.failureStage);
      }
      span.end();
    }
  }
  return {
    turn: <T>(run: () => Promise<T>, context?: TripTrace) => observe('trip-chat', 'agent', run, context),
    compact: <T>(run: () => Promise<T>, context?: TripTrace) => observe('trip-context-compression', 'agent', run, context),
    request: (messages: DiagnosticMessage[], previous?: Record<string, unknown>) => {
      const scope = active.getStore();
      if (scope?.kind !== 'agent') return;
      scope.span.setAttribute(`${OBS}.input`, diagnosticJson({ entry: scope.sessionId ? 'website_conversation' : 'legacy_chat',
        turn: scope.turn, messages, previous }));
    },
    reply: (text: string) => {
      const scope = active.getStore();
      if (scope?.kind === 'agent') scope.summary.reply = String(maskTripData({ data: text }));
    },
    proposed: (criteria: Record<string, unknown>) => {
      const scope = active.getStore();
      if (scope?.kind === 'agent') scope.summary.proposedCriteria = maskTripData({ data: criteria });
    },
    clarification: (reason: ClarificationReason) => {
      const scope = active.getStore();
      if (scope?.kind === 'agent') scope.summary.clarificationReason = reason;
    },
    phase: (phase: Phase) => { const scope = active.getStore(); if (scope) scope.phase.current = phase; },
    outcome: (outcome: Outcome) => { const scope = active.getStore(); if (scope) scope.summary.outcome = outcome; },
    prompt: (requested: boolean, prompt?: TripPromptReference) => {
      const scope = active.getStore();
      if (!scope) return;
      scope.summary.promptSource = prompt ? 'remote' : requested ? 'fallback' : 'builtin';
      if (prompt) scope.summary.promptVersion = prompt.version;
    },
    searchResult: (coverage: Coverage, resultCount: number, cities?: string[]) => {
      const scope = active.getStore();
      if (!scope || scope.kind !== 'tool') return;
      Object.assign(scope.summary, { coverage, resultCount });
      scope.span.setAttribute(`${OBS}.output`, diagnosticJson({ coverage, resultCount, cities: cities?.slice(0, 5) }));
    },
    search: <T>(run: () => Promise<T>, criteria?: Record<string, unknown>) => observe('search_round_trips', 'tool', span => {
      if (criteria) span?.setAttribute(`${OBS}.input`, diagnosticJson(criteria));
      return run();
    }),
    model: <T>(model: string, run: (report: (usage?: Usage, output?: ModelReply) => void) => Promise<T>, prompt?: TripPromptReference,
      messages?: DiagnosticMessage[]) => observe('model-attempt', 'generation', span => {
        if (messages) span?.setAttribute(`${OBS}.input`, diagnosticJson(messages));
        // Only the known production model name; gateway configuration is not telemetry.
        if (model === 'deepseek-flash') span?.setAttribute(`${OBS}.model.name`, model);
        if (prompt) {
          span?.setAttribute(`${OBS}.prompt.name`, prompt.name);
          span?.setAttribute(`${OBS}.prompt.version`, prompt.version);
        }
        return run((value, output) => {
          if (output) span?.setAttribute(`${OBS}.output`, diagnosticJson(output));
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
          ...config, mask: maskTripData, timeout: 3, flushAt: 32, flushInterval: 5, mediaUploadEnabled: false,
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
