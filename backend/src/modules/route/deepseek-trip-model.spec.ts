import { HumanMessage } from '@langchain/core/messages';
import { DeepSeekTripModel } from './deepseek-trip-model';
import { TripAiBudget } from './trip-ai-budget';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { tripTelemetry, TripTelemetry } from './trip-telemetry';

it('budgets tool-free compression and does not send an empty tools array to DeepSeek', async () => {
  const env = process.env;
  const usage = { prompt_tokens: 100, completion_tokens: 20 };
  process.env = { ...env, SITE_AUTH_ENABLED: 'true', TRIP_AI_ENABLED: 'true', DEEPSEEK_API_KEY: 'fixture',
    DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_BASE_URL: 'https://api.deepseek.com', TRIP_AI_BUDGET_DATABASE_URL: 'fixture' };
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id: 'summary', model: 'deepseek-flash', usage,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '合成摘要' } }] }));
  const receipts: unknown[] = [];
  const run = jest.fn(async (_db, _channel, send, getUsage) => { const result = await send(); receipts.push(getUsage(result)); return result; });
  try {
    const model = new DeepSeekTripModel({ run } as unknown as TripAiBudget);
    expect((await model.invokeChat([new HumanMessage('压缩合成数据')], [], AbortSignal.timeout(5000))).text).toBe('合成摘要');
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).not.toHaveProperty('tools');
    expect(run).toHaveBeenCalledTimes(1);
    expect(receipts).toEqual([usage]);
  } finally { process.env = env; fetch.mockRestore(); }
});

it('budgets each LangChain attempt separately and preserves raw DeepSeek usage on success', async () => {
  const env = process.env;
  const usage = { prompt_tokens: 10, prompt_cache_hit_tokens: 5, prompt_cache_miss_tokens: 5, completion_tokens: 2 };
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ error: { message: 'unavailable' } }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ id: 'fixture', model: 'deepseek-flash', usage,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '从哪里出发？' } }] }));
  const receipts: unknown[] = [];
  const run = jest.fn(async (_db: string, _channel: string, send: () => PromiseLike<unknown>, getUsage: (value: unknown) => unknown) => {
    const result = await send();
    receipts.push(getUsage(result));
    return result;
  });
  process.env = { ...env, SITE_AUTH_ENABLED: 'true', TRIP_AI_ENABLED: 'true', DEEPSEEK_API_KEY: 'fixture',
    DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_BASE_URL: 'https://api.deepseek.com', TRIP_AI_BUDGET_DATABASE_URL: 'fixture' };
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const spans = tripTelemetry(provider.getTracer('test'));
  try {
    const model = new DeepSeekTripModel({ run } as unknown as TripAiBudget, { spans } as TripTelemetry);
    const reply = await spans.turn(() => model.invokeChat([new HumanMessage('上海出发；13800138000')], [{
      type: 'function', function: { name: 'search_round_trips', parameters: { type: 'object' } },
    }, { type: 'function', function: { name: 'update_trip_requirements', parameters: { type: 'object' } } }], AbortSignal.timeout(5000)));
    expect(reply.text).toBe('从哪里出发？');
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).tools.map((entry: { function: { name: string } }) => entry.function.name))
      .toEqual(['search_round_trips', 'update_trip_requirements']);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map(([db, channel]) => [db, channel])).toEqual([['fixture', 'chat'], ['fixture', 'chat']]);
    expect(receipts).toEqual([usage]);
    const generations = exporter.getFinishedSpans().filter(s => s.name === 'model-attempt');
    expect(generations).toHaveLength(2);
    expect(JSON.parse(String(generations[1].attributes['langfuse.observation.input']))).toEqual([{ role: 'user', content: '上海出发；[电话]' }]);
    expect(JSON.parse(String(generations[1].attributes['langfuse.observation.output']))).toEqual({ text: '从哪里出发？', toolCalls: [] });
    expect(JSON.stringify(generations.map(s => s.attributes))).not.toContain('13800138000');
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).messages.at(-1).content).toBe('上海出发；13800138000');
  } finally {
    await provider.shutdown();
    process.env = env;
    fetch.mockRestore();
  }
});
