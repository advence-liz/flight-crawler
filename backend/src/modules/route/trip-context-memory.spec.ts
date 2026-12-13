import { compactSummary, contextExcerpt, modelContext, SUMMARY_INPUT_CHAR_BUDGET } from './trip-context-memory';

it('retains exact short text and marks bounded head/tail excerpts', () => {
  expect(contextExcerpt('短回复')).toBe('短回复');
  const original = '开头' + '长'.repeat(3000) + '结尾';
  const excerpt = contextExcerpt(original);
  expect(excerpt.length).toBe(1500);
  expect(excerpt).toContain('上下文摘录');
  expect(excerpt.startsWith('开头')).toBe(true);
  expect(excerpt.endsWith('结尾')).toBe(true);
});

it('does not truncate latest user input and never mutates stored messages', () => {
  const messages = [{ role: 'assistant' as const, content: '旧'.repeat(5000) }, { role: 'user' as const, content: '最新明确要求' }];
  const context = modelContext(messages, '摘要');
  expect(context[1]).toEqual(messages[1]);
  expect(context[0].content.length).toBeLessThanOrEqual(1500);
  expect(messages[0].content.length).toBe(5000);
  expect(() => modelContext(Array.from({ length: 11 }, () => ({ role: 'user', content: '长'.repeat(1000) })), '')).toThrow('上下文过长');
});

it('bounds serialized summary batches, preserves full text and passes one shared deadline', async () => {
  const source = '原'.repeat(24000);
  const summarize = jest.fn(async (previousSummary: string, messages: { content: string }[], signal: AbortSignal) => {
    expect(signal.aborted).toBe(false);
    expect(JSON.stringify({ previousSummary, messages }).length).toBeLessThanOrEqual(SUMMARY_INPUT_CHAR_BUDGET);
    return '滚动摘要';
  });
  expect(await compactSummary('', [{ role: 'assistant', content: source }], summarize)).toBe('滚动摘要');
  expect(summarize.mock.calls.length).toBeGreaterThan(1);
  expect(new Set(summarize.mock.calls.map(([, , signal]) => signal)).size).toBe(1);
  expect(summarize.mock.calls.flatMap(([, messages]) => messages as { content: string }[]).map(item => item.content).join('')).toBe(source);
  for (const [previousSummary, messages] of summarize.mock.calls) expect(JSON.stringify({ previousSummary, messages }).length).toBeLessThanOrEqual(SUMMARY_INPUT_CHAR_BUDGET);
});

it('rejects unbounded source before a model call and never retries a failed batch', async () => {
  const summarize = jest.fn().mockRejectedValue(new Error('synthetic failure'));
  await expect(compactSummary('', [{ role: 'assistant', content: '长'.repeat(60001) }], summarize)).rejects.toThrow('旧对话过长');
  expect(summarize).not.toHaveBeenCalled();
  await expect(compactSummary('', [{ role: 'assistant', content: '长'.repeat(24000) }], summarize)).rejects.toThrow('synthetic failure');
  expect(summarize).toHaveBeenCalledTimes(1);
});

it('enforces serialized limits including escaped input and limits calls', async () => {
  const summarize = jest.fn().mockResolvedValue('摘要');
  const source = '\u0000'.repeat(20000);
  await expect(compactSummary('', [{ role: 'assistant', content: source }], summarize)).rejects.toThrow('压缩未完成');
  expect(summarize).toHaveBeenCalledTimes(8);
  for (const [previousSummary, messages] of summarize.mock.calls) expect(JSON.stringify({ previousSummary, messages }).length).toBeLessThanOrEqual(SUMMARY_INPUT_CHAR_BUDGET);
});
