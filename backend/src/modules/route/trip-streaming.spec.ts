import { HumanMessage } from '@langchain/core/messages';
import { DeepSeekTripModel } from './deepseek-trip-model';
import { TripAiBudget } from './trip-ai-budget';

function providerChunk(content: string | null, finish_reason: string | null = null, usage?: unknown) {
  return `data: ${JSON.stringify({ id: 'stream-fixture', object: 'chat.completion.chunk', created: 1, model: 'deepseek-flash',
    choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`;
}

const originalEnv = process.env;
beforeEach(() => { process.env = { ...originalEnv, SITE_AUTH_ENABLED: 'true', TRIP_AI_ENABLED: 'true', DEEPSEEK_API_KEY: 'fixture',
  DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_BASE_URL: 'https://api.deepseek.com', TRIP_AI_BUDGET_DATABASE_URL: 'fixture' }; });
afterEach(() => { process.env = originalEnv; jest.restoreAllMocks(); });

it('streams native provider deltas before completion and settles final raw cache usage', async () => {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream({ start(controller) { body = controller; } }),
    { headers: { 'content-type': 'text/event-stream' } }));
  const usage = { prompt_tokens: 10, prompt_cache_hit_tokens: 8, prompt_cache_miss_tokens: 2, completion_tokens: 2, total_tokens: 12 };
  const receipts: unknown[] = [];
  const run = jest.fn(async (_db, _channel, send, getUsage) => { const result = await send(); receipts.push(getUsage(result)); return result; });
  const deltas: string[] = [];
  let gotDelta!: () => void;
  const partial = new Promise<void>(resolve => { gotDelta = resolve; });
  const model = new DeepSeekTripModel({ run } as unknown as TripAiBudget);
  expect(model.streamingEnabled()).toBe(true);
  const pending = model.invokeChat([new HumanMessage('合成问题')], [], AbortSignal.timeout(5000), undefined, delta => { deltas.push(delta); gotDelta(); });
  body.enqueue(new TextEncoder().encode(providerChunk('从哪')));
  await partial;
  expect(deltas).toEqual(['从哪']);
  expect(receipts).toEqual([]);
  body.enqueue(new TextEncoder().encode(providerChunk('里出发？') + providerChunk(null, 'stop', usage) + 'data: [DONE]\n\n'));
  body.close();
  expect((await pending).text).toBe('从哪里出发？');
  expect(receipts).toEqual([usage]);
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('never retries a provider stream after text and retains unknown budget on interruption', async () => {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream({ start(controller) { body = controller; } })));
  const reserve = jest.fn().mockResolvedValue({ id: 'ticket', startedAt: Date.now() });
  const markUnknown = jest.fn().mockResolvedValue(undefined);
  const settle = jest.fn();
  const budget = new TripAiBudget({ reserve, markUnknown, settle } as never);
  const model = new DeepSeekTripModel(budget);
  const pending = model.invokeChat([new HumanMessage('合成问题')], [], AbortSignal.timeout(5000), undefined,
    () => body.error(Object.assign(new Error('fixture broken connection'), { name: 'APIConnectionError' })));
  body.enqueue(new TextEncoder().encode(providerChunk('从哪')));
  await expect(pending).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(markUnknown).toHaveBeenCalledWith('fixture', 'ticket');
  expect(settle).not.toHaveBeenCalled();
  process.env.TRIP_AI_STREAMING_ENABLED = 'false';
  expect(model.streamingEnabled()).toBe(false);
});

it('retains a full reservation for an otherwise successful stream with unknown usage', async () => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(providerChunk('从哪里出发？') + providerChunk(null, 'stop') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }));
  const reserve = jest.fn().mockResolvedValue({ id: 'unknown', startedAt: Date.now() });
  const markUnknown = jest.fn().mockResolvedValue(undefined);
  const settle = jest.fn();
  const model = new DeepSeekTripModel(new TripAiBudget({ reserve, markUnknown, settle } as never));
  expect((await model.invokeChat([new HumanMessage('合成问题')], [], AbortSignal.timeout(5000), undefined, () => {})).text).toBe('从哪里出发？');
  expect(markUnknown).toHaveBeenCalledWith('fixture', 'unknown');
  expect(settle).not.toHaveBeenCalled();
});
