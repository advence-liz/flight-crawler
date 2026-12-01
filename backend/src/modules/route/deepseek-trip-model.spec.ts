import { HumanMessage } from '@langchain/core/messages';
import { DeepSeekTripModel } from './deepseek-trip-model';
import { TripAiBudget } from './trip-ai-budget';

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
  try {
    const model = new DeepSeekTripModel({ run } as unknown as TripAiBudget);
    const reply = await model.invokeChat([new HumanMessage('查航班')], {
      type: 'function', function: { name: 'search_round_trips', parameters: { type: 'object' } },
    }, AbortSignal.timeout(5000));
    expect(reply.text).toBe('从哪里出发？');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map(([db, channel]) => [db, channel])).toEqual([['fixture', 'chat'], ['fixture', 'chat']]);
    expect(receipts).toEqual([usage]);
  } finally {
    process.env = env;
    fetch.mockRestore();
  }
});
