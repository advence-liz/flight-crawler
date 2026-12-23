import { AIMessage } from '@langchain/core/messages';
import { TripStreamJournal } from './trip-stream-journal';
import { createHash, randomUUID } from 'node:crypto';
import { InMemoryStore } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { PostgresStore } from '@langchain/langgraph-checkpoint-postgres/store';
import { Pool, type PoolClient } from 'pg';
import { TripAgentService } from './trip-agent.service';
import { stepAgent } from './trip-agent.fixture';
import { TripConversationService } from './trip-conversation.service';
import { TripConversationHistory } from './trip-conversation-history';

const database = process.env.TEST_TRIP_AI_DATABASE_URL;
const id = randomUUID();
const other = randomUUID();
const message = { id: 'turn-1', text: '查周末往返' };

function setup() {
  const criteria = { origin: '上海', card: '666' };
  const chat = jest.fn().mockResolvedValueOnce({ text: '找到长沙', criteria }).mockResolvedValue({ text: '已更新' });
  const summarize = jest.fn().mockResolvedValue('用户希望周末直飞往返；以最新结构化条件为准。');
  return { criteria, chat, summarize, service: new TripConversationService(stepAgent(chat, summarize) as unknown as TripAgentService) };
}

it('shares only explicit personal memories across new conversations and never across accounts', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  const put = jest.spyOn(InMemoryStore.prototype, 'put');
  try {
    chat.mockReset().mockResolvedValueOnce({ text: '已记住上海和直飞。', memoryChanges: { origin: '上海', maxTransfers: 0 } }).mockResolvedValue({ text: '继续查找' });
    const first = await service.sendMessage(account, { id: 'remember', text: '请记住我常从上海出发，只坐直飞' }, async () => {});
    expect(first.turn.reply).not.toHaveProperty('memoryChanges');
    await service.reset(account);
    await service.send(account, { id: 'recall', text: '找个周末' }, async () => {});
    expect(chat.mock.calls[1][0]).toMatchObject({ personalMemory: { origin: '上海', maxTransfers: 0 } });
    expect(chat.mock.calls[1][0].messages).toEqual([{ role: 'user', content: '找个周末' }]);
    expect(chat.mock.calls[1][0].previous).toBeUndefined();
    await service.send(randomUUID(), { id: 'isolated', text: '找个周末' }, async () => {});
    expect(chat.mock.calls[2][0]).not.toHaveProperty('personalMemory');
    expect(put.mock.calls.every(([namespace]) => namespace[0] === 'tripusers')).toBe(true);
    expect(put.mock.calls).toHaveLength(1);
    expect((await service.page(account, { sessionId: first.sessionId })).turns[0].message.text).toContain('请记住');
  } finally { put.mockRestore(); await service.onModuleDestroy(); }
});

it('corrects and forgets durable preferences without changing saved old conversations', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  try {
    chat.mockReset().mockResolvedValueOnce({ text: '已记住', memoryChanges: { origin: '上海', card: '666' } })
      .mockResolvedValueOnce({ text: '已更正', memoryChanges: { origin: '杭州' } })
      .mockResolvedValueOnce({ text: '已忘记', memoryChanges: { card: null, origin: null } })
      .mockResolvedValue({ text: '新对话' });
    await service.send(account, { id: 'set', text: '记住上海和666卡' }, async () => {});
    await service.reset(account);
    await service.send(account, { id: 'correct', text: '记住以后默认杭州出发' }, async () => {});
    await service.reset(account);
    await service.send(account, { id: 'forget', text: '忘记我的出发地和权益卡' }, async () => {});
    expect(chat.mock.calls[2][0]).toMatchObject({ personalMemory: { origin: '杭州', card: '666' } });
    await service.reset(account);
    await service.send(account, { id: 'fresh', text: '新行程' }, async () => {});
    expect(chat.mock.calls[3][0]).not.toHaveProperty('personalMemory');
    expect((await service.sessions(account)).sessions).toHaveLength(4);
  } finally { await service.onModuleDestroy(); }
});

it('keeps guest threads free of personal memory reads and writes while preserving dedup and quota', async () => {
  const { service, chat } = setup();
  chat.mockReset().mockResolvedValueOnce({ text: '找到长沙', criteria: { origin: '上海', card: '666' } }).mockResolvedValue({ text: '继续' });
  const account = `guest:${randomUUID()}`;
  const reserve = jest.fn().mockResolvedValue(undefined);
  const context = await service['getStore']();
  const thread = service['config'](account).configurable.thread_id;
  await context.personal.apply(thread, { origin: '上海' });
  try {
    const first = await service.sendMessage(account, { id: 'guest-1', text: '周末从上海出发' }, reserve, undefined, undefined, true);
    expect(chat.mock.calls[0][0]).not.toHaveProperty('personalMemory');
    expect(chat.mock.calls[0][3]).toBe(false);
    await expect(service.sendMessage(account, { id: 'guest-1', text: '周末从上海出发' }, reserve, undefined, undefined, true)).resolves.toEqual(first);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(chat).toHaveBeenCalledTimes(1);
    chat.mockResolvedValueOnce({ text: '游客回答', memoryChanges: { origin: '北京' } });
    const second = await service.sendMessage(account, { id: 'guest-2', text: '继续' }, reserve, undefined, undefined, true);
    expect(second.turn.reply).toEqual({ text: '游客回答' });
    expect(await context.personal.read(thread)).toEqual({ origin: '上海' });
    expect(chat.mock.calls[1][0]).not.toHaveProperty('personalMemory');
    expect(chat.mock.calls[1][3]).toBe(false);
    expect(reserve).toHaveBeenCalledTimes(2);
  } finally { await service.onModuleDestroy(); }
});

it('does not confirm failed memory writes or repeat successful writes on completed-message retries', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  const reserve = jest.fn();
  chat.mockReset().mockResolvedValue({ text: '已记住', memoryChanges: { origin: '上海' } });
  const put = jest.spyOn(InMemoryStore.prototype, 'put').mockRejectedValueOnce(new Error('synthetic memory outage'));
  const input = { id: 'remember-retry', text: '记住以后默认上海出发' };
  try {
    await expect(service.send(account, input, reserve)).rejects.toMatchObject({ status: 503 });
    put.mockRejectedValueOnce(new Error('synthetic memory still unavailable'));
    await expect(service.page(account)).rejects.toMatchObject({ status: 503 });
    const saved = await service.send(account, input, reserve);
    expect(saved.reply).toEqual({ text: '已记住' });
    await expect(service.send(account, input, reserve)).resolves.toEqual(saved);
    expect(put).toHaveBeenCalledTimes(3);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(chat).toHaveBeenCalledTimes(1);
  } finally { put.mockRestore(); await service.onModuleDestroy(); }
});

it('does not resurrect a forgotten preference when an earlier remember write committed but its response failed', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  const remember = { id: 'remember-ambiguous', text: '记住上海出发' };
  const put = InMemoryStore.prototype.put;
  const fault = jest.spyOn(InMemoryStore.prototype, 'put').mockImplementationOnce(async function (...args) {
    await put.apply(this, args);
    throw new Error('synthetic response lost after commit');
  });
  chat.mockReset().mockResolvedValueOnce({ text: '已记住', memoryChanges: { origin: '上海' } })
    .mockResolvedValueOnce({ text: '已忘记', memoryChanges: { origin: null } })
    .mockResolvedValue({ text: '已记住', memoryChanges: { origin: '上海' } });
  try {
    await expect(service.send(account, remember, async () => {})).rejects.toMatchObject({ status: 503 });
    await service.send(account, { id: 'forget-after', text: '忘记出发地' }, async () => {});
    await service.send(account, remember, async () => {});
    expect(chat).toHaveBeenCalledTimes(2);
    const context = await service['getStore']();
    expect(await context.personal.read(service['config'](account).configurable.thread_id)).toEqual({});
  } finally { fault.mockRestore(); await service.onModuleDestroy(); }
});

it('loads current preferences rather than resurrecting an old conversation snapshot', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  chat.mockReset().mockResolvedValueOnce({ text: '已记住', memoryChanges: { origin: '上海' } })
    .mockResolvedValueOnce({ text: '已忘记', memoryChanges: { origin: null } }).mockResolvedValue({ text: '继续' });
  try {
    const old = await service.sendMessage(account, { id: 'set', text: '记住上海出发' }, async () => {});
    await service.reset(account);
    await service.send(account, { id: 'forget', text: '忘记出发地' }, async () => {});
    await service.resume(account, old.sessionId);
    await service.send(account, { id: 'continue-old', text: '继续' }, async () => {});
    expect(chat.mock.calls[2][0]).not.toHaveProperty('personalMemory');
  } finally { await service.onModuleDestroy(); }
});

it('restores completed turns by account, deduplicates, preserves criteria and clears only its thread', async () => {
  const { service, chat, criteria } = setup();
  const reserve = jest.fn().mockResolvedValue(undefined);
  try {
    await expect(service.send(id, { ...message, previous: criteria }, reserve)).rejects.toMatchObject({ status: 400 });
    const first = await service.send(id, message, reserve);
    await expect(service.send(id, message, reserve)).resolves.toEqual(first);
    expect(reserve).toHaveBeenCalledTimes(1);
    await expect(service.read(id)).resolves.toEqual({ turns: [first] });
    await expect(service.read(other)).resolves.toEqual({ turns: [] });
    const firstTrace = chat.mock.calls[0][1];
    expect(firstTrace).toEqual({ sessionId: expect.stringMatching(/^[a-f0-9-]{36}$/), turn: 1 });
    await service.send(id, { id: 'turn-2', text: '返程晚一点' }, reserve);
    expect(chat).toHaveBeenLastCalledWith({ previous: criteria, messages: [
      { role: 'user', content: message.text }, { role: 'assistant', content: '找到长沙' }, { role: 'user', content: '返程晚一点' },
    ] }, { ...firstTrace, turn: 2 }, undefined, true);
    await service.send(other, message, reserve);
    expect(chat.mock.calls[2][1].sessionId).not.toBe(firstTrace.sessionId);
    await service.reset(id);
    await expect(service.read(id)).resolves.toEqual({ turns: [] });
    await expect(service.read(other)).resolves.toMatchObject({ turns: [{ message }] });
    await service.send(id, message, reserve);
    expect(chat).toHaveBeenLastCalledWith({ previous: undefined, messages: [{ role: 'user', content: message.text }] }, { sessionId: expect.any(String), turn: 1 }, undefined, true);
    expect(chat.mock.calls[3][1].sessionId).not.toBe(firstTrace.sessionId);
  } finally {
    await service.onModuleDestroy();
  }
});

it('loads an empty current page after a failed first reply without accepting unknown archives', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  const reserve = jest.fn();
  chat.mockReset().mockRejectedValueOnce(new Error('synthetic model outage')).mockResolvedValue({ text: '恢复后的回答' });
  try {
    await expect(service.send(account, message, reserve)).rejects.toMatchObject({ status: 503 });
    await expect(service.page(account)).resolves.toEqual({ sessionId: null, session: null, turns: [], hasMore: false, before: null });
    await expect(service.sessions(account)).resolves.toEqual({ sessions: [], nextOffset: null });
    await expect(service.page(account, { sessionId: randomUUID() })).rejects.toMatchObject({ status: 404 });
    expect(reserve).toHaveBeenCalledTimes(1);
    const result = await service.send(account, message, reserve);
    expect((await service.read(account)).turns).toEqual([result]);
  } finally { await service.onModuleDestroy(); }
});

it('handles idle connection errors on both owned pools without an uncaught exception', async () => {
  const prior = process.env.TRIP_CHAT_DATABASE_URL;
  process.env.TRIP_CHAT_DATABASE_URL = 'postgresql://fixture@127.0.0.1:1/flight_regression_test';
  const { service } = setup();
  const client = { query: jest.fn().mockResolvedValue({ rows: [] }), release: jest.fn() };
  const connect = jest.spyOn(Pool.prototype, 'connect').mockImplementation(async () => client as unknown as PoolClient);
  const saverSetup = jest.spyOn(PostgresSaver.prototype, 'setup').mockResolvedValue();
  const storeSetup = jest.spyOn(PostgresStore.prototype, 'setup').mockResolvedValue();
  const archiveSetup = jest.spyOn(TripConversationHistory.prototype, 'setup').mockResolvedValue();
  const journalSetup = jest.spyOn(TripStreamJournal.prototype, 'setup').mockResolvedValue();
  try {
    const context = await service['getStore']();
    const pool = (context.store as PostgresStore)['core'].pool as Pool;
    expect(() => pool.emit('error', new Error('synthetic idle connection loss'))).not.toThrow();
    expect(() => service['pool']!.emit('error', new Error('synthetic idle connection loss'))).not.toThrow();
  } finally {
    await service.onModuleDestroy();
    connect.mockRestore(); saverSetup.mockRestore(); storeSetup.mockRestore(); archiveSetup.mockRestore(); journalSetup.mockRestore();
    if (prior === undefined) delete process.env.TRIP_CHAT_DATABASE_URL;
    else process.env.TRIP_CHAT_DATABASE_URL = prior;
  }
});

it('retains unchecked requirements beyond the model message window, then clears them explicitly', async () => {
  const { service, chat, criteria } = setup();
  const account = randomUUID();
  const reserve = async () => {};
  chat.mockReset().mockResolvedValueOnce({ text: '航班候选，天气未核验', criteria, unverifiedConstraints: ['不下雨'] })
    .mockResolvedValue({ text: '继续说明' });
  try {
    const first = await service.send(account, message, reserve);
    await expect(service.read(account)).resolves.toEqual({ turns: [first] });
    for (let i = 2; i <= 8; i++) await service.send(account, { id: `turn-${i}`, text: '解释一下' }, reserve);
    expect(chat.mock.calls[7][0]).toMatchObject({ previous: criteria, unverifiedConstraints: ['不下雨'] });
    expect(chat.mock.calls[7][0].messages.some((item: { content: string }) => item.content.includes('天气未核验'))).toBe(false);
    chat.mockResolvedValueOnce({ text: '已取消天气要求', criteria, unverifiedConstraints: [] });
    await service.send(account, { id: 'turn-9', text: '不要求天气了' }, reserve);
    await service.send(account, { id: 'turn-10', text: '返程晚一点' }, reserve);
    expect(chat.mock.calls[9][0]).toMatchObject({ unverifiedConstraints: [] });
    await service.reset(account);
    await service.send(account, message, reserve);
    expect(chat.mock.calls[10][0]).not.toHaveProperty('unverifiedConstraints');
  } finally { await service.onModuleDestroy(); }
});

it('compacts model context to ten stored messages while retaining and paginating every raw turn', async () => {
  const { service, chat, summarize } = setup();
  const account = randomUUID();
  const reserve = jest.fn();
  const all = [];
  try {
    for (let n = 1; n <= 28; n++) all.push(await service.send(account, { id: `memory-${n}`, text: `合成请求 ${n}` }, reserve));
    expect(chat.mock.calls.every(([input]) => input.messages.length <= 9)).toBe(true);
    expect(summarize).toHaveBeenCalledTimes(23);
    expect(chat.mock.calls[5][0].summary).toContain('用户希望周末');
    expect(summarize.mock.calls[0][1]).toEqual([{ role: 'user', content: '合成请求 1' }, { role: 'assistant', content: '找到长沙' }]);
    const latest = await service.page(account);
    expect(latest).toMatchObject({ turns: all.slice(8), before: 9, hasMore: true });
    await expect(service.page(account, { before: latest.before })).resolves.toMatchObject({ turns: all.slice(0, 8), before: null, hasMore: false });
    await expect(service.send(account, { id: 'memory-1', text: '合成请求 1' }, reserve)).resolves.toEqual(all[0]);
    expect(reserve).toHaveBeenCalledTimes(28);
    expect(chat).toHaveBeenCalledTimes(28);
  } finally { await service.onModuleDestroy(); }
});

it('bounds long model context and summary inputs without truncating raw history', async () => {
  const { service, chat, summarize } = setup();
  const account = randomUUID();
  const long = '完整开头' + '航班说明'.repeat(6000) + '完整结尾';
  chat.mockReset().mockResolvedValueOnce({ text: long }).mockResolvedValue({ text: '继续说明' });
  try {
    for (let n = 1; n <= 6; n++) await service.send(account, { id: `long-${n}`, text: `查询 ${n}` }, async () => {});
    const excerpt = chat.mock.calls[1][0].messages[1].content;
    expect(excerpt.length).toBeLessThanOrEqual(1500);
    expect(excerpt).toContain('上下文摘录');
    expect(excerpt.startsWith('完整开头')).toBe(true);
    expect(excerpt.endsWith('完整结尾')).toBe(true);
    expect(summarize.mock.calls.length).toBeGreaterThan(1);
    for (const [summary, messages] of summarize.mock.calls) {
      expect(JSON.stringify({ previousSummary: summary, messages }).length).toBeLessThanOrEqual(12000);
    }
    const summarized = summarize.mock.calls.flatMap(([, messages]) => messages).filter(item => item.role === 'assistant').map(item => item.content).join('');
    expect(summarized).toBe(long);
    expect((await service.read(account)).turns[0].reply.text).toBe(long);
  } finally { await service.onModuleDestroy(); }
});

it('persists summary anchors and repairs a mismatching checkpoint from the archived source without model calls', async () => {
  const { service, chat, summarize } = setup();
  const account = randomUUID();
  try {
    for (let n = 1; n <= 8; n++) await service.send(account, { id: `anchored-${n}`, text: `请求 ${n}` }, async () => {});
    const context = await service['getStore']();
    const config = service['sessionConfig'](account, (await service.page(account)).sessionId!);
    const good = (await context.graph.getState(config)).values;
    expect(good.summaryThrough).toEqual({ sequence: 3, messageId: 'anchored-3' });
    await context.graph.updateState(config, { summary: '错误的摘要', summaryThrough: { sequence: 3, messageId: 'wrong-message' } }, 'finalize');
    const calls = [chat.mock.calls.length, summarize.mock.calls.length];
    await service.page(account);
    const restored = (await context.graph.getState(config)).values;
    expect(restored.summary).toBe(good.summary);
    expect(restored.summaryThrough).toEqual(good.summaryThrough);
    expect([chat.mock.calls.length, summarize.mock.calls.length]).toEqual(calls);
  } finally { await service.onModuleDestroy(); }
});

it('does not advance summary provenance or lose history when a later compaction batch fails', async () => {
  const { service, chat, summarize } = setup();
  const account = randomUUID();
  chat.mockReset().mockResolvedValueOnce({ text: '长回复'.repeat(8000) }).mockResolvedValue({ text: '继续' });
  try {
    for (let n = 1; n <= 5; n++) await service.send(account, { id: `partial-${n}`, text: `请求 ${n}` }, async () => {});
    summarize.mockResolvedValueOnce('部分摘要').mockRejectedValueOnce(new Error('second batch failed'));
    await expect(service.send(account, { id: 'partial-6', text: '继续' }, async () => {})).rejects.toMatchObject({ status: 503 });
    const context = await service['getStore']();
    const snapshot = (await context.graph.getState(service['sessionConfig'](account, (await service.page(account)).sessionId!))).values;
    expect(snapshot.summaryThrough).toBeUndefined();
    expect(snapshot.historyCount).toBe(5);
    expect((await service.read(account)).turns).toHaveLength(5);
    expect(chat).toHaveBeenCalledTimes(5);
    await service.send(account, { id: 'partial-6', text: '继续' }, async () => {});
    expect(chat).toHaveBeenCalledTimes(6);
  } finally { await service.onModuleDestroy(); }
});

it('archives old sessions on new dialogue without mixing them into current memory or another account', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  const reserve = jest.fn();
  try {
    const first = await service.send(account, message, reserve);
    const { sessionId } = await service.page(account);
    await service.reset(account);
    await expect(service.read(account)).resolves.toEqual({ turns: [] });
    await expect(service.sessions(account)).resolves.toMatchObject({ sessions: [{ id: sessionId, title: message.text }], nextOffset: null });
    await expect(service.page(account, { sessionId })).resolves.toMatchObject({ turns: [first], sessionId });
    await expect(service.page(randomUUID(), { sessionId })).rejects.toMatchObject({ status: 404 });
    await service.send(account, { id: 'new-turn', text: '一个全新的需求' }, reserve);
    expect(chat.mock.calls[1][0]).toEqual({ previous: undefined, messages: [{ role: 'user', content: '一个全新的需求' }] });
    expect((await service.sessions(account)).sessions).toHaveLength(2);
    expect(reserve).toHaveBeenCalledTimes(2);
  } finally { await service.onModuleDestroy(); }
});

it('keeps the original history and does not answer if compression fails, then retries safely', async () => {
  const { service, chat, summarize } = setup();
  const account = randomUUID();
  try {
    for (let n = 1; n <= 5; n++) await service.send(account, { id: `kept-${n}`, text: `原始请求 ${n}` }, async () => {});
    summarize.mockRejectedValueOnce(new Error('synthetic summarizer outage'));
    const next = { id: 'after-five', text: '继续查' };
    await expect(service.send(account, next, async () => {})).rejects.toMatchObject({ status: 503 });
    expect(chat).toHaveBeenCalledTimes(5);
    expect((await service.read(account)).turns).toHaveLength(5);
    await service.send(account, next, async () => {});
    expect((await service.read(account)).turns).toHaveLength(6);
    expect(chat).toHaveBeenCalledTimes(6);
  } finally { await service.onModuleDestroy(); }
});

it('repairs an interrupted history transaction without reserving or answering again', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  const reserve = jest.fn();
  const save = TripConversationHistory.prototype.save;
  let failed = false;
  const fault = jest.spyOn(TripConversationHistory.prototype, 'save').mockImplementation(async function (...args) {
    if (!failed && args[1].turns?.length) { failed = true; throw new Error('synthetic archive outage'); }
    return save.apply(this, args);
  });
  try {
    await expect(service.send(account, message, reserve)).rejects.toMatchObject({ status: 503 });
    const repaired = await service.send(account, message, reserve);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect((await service.read(account)).turns).toEqual([repaired]);
    await expect(service.send(account, { ...message, text: '不同内容' }, reserve)).rejects.toMatchObject({ status: 409 });
  } finally { fault.mockRestore(); await service.onModuleDestroy(); }
});

it('retries regression cleanup after detachment failure without reviving or exposing deleted archives', async () => {
  const { service } = setup();
  const account = 'trip-regression:12345:1';
  const reserve = jest.fn();
  const protectedAccount = randomUUID();
  try {
    for (let n = 1; n <= 8; n++) await service.send(account, { id: `cleanup-${n}`, text: `合成回归 ${n}` }, reserve);
    await service.send(protectedAccount, message, reserve);
    const fault = jest.spyOn(TripConversationHistory.prototype, 'detach').mockRejectedValueOnce(new Error('synthetic detach outage'));
    try {
      await expect(service.reset(account, true)).rejects.toMatchObject({ status: 503 });
      await expect(service.reset(account, true)).resolves.toBeUndefined();
    } finally { fault.mockRestore(); }
    expect((await service.sessions(account)).sessions).toEqual([]);
    expect((await service.read(account)).turns).toEqual([]);
    expect((await service.read(protectedAccount)).turns).toHaveLength(1);
    await expect(service.reset(protectedAccount, true)).rejects.toMatchObject({ status: 400 });
    expect(reserve).toHaveBeenCalledTimes(9);
  } finally { await service.onModuleDestroy(); }
});

it.each([{ sessionId: 'invalid' }, { before: 0 }, { before: -1 }, { before: 'not-a-number' }, { before: 1.5 }, { extra: 'field' }])('rejects invalid history parameters %j before calling a model', async input => {
  const { service, chat, summarize } = setup();
  try {
    await expect(service.page(randomUUID(), input)).rejects.toMatchObject({ status: 400 });
    expect(chat).not.toHaveBeenCalled();
    expect(summarize).not.toHaveBeenCalled();
  } finally { await service.onModuleDestroy(); }
});

it('folds a legacy account-thread checkpoint into the archive without losing turns', async () => {
  const { service, chat, summarize } = setup();
  const account = randomUUID();
  const legacySession = randomUUID();
  const thread = createHash('sha256').update(`suixinfei-trip-conversation-v1:${account}`).digest('hex');
  const legacy = Array.from({ length: 20 }, (_, n) => ({ message: { id: `legacy-${n}`, text: `旧请求 ${n}` }, reply: { text: `旧回答 ${n}` } }));
  try {
    const context = await service['getStore']();
    // Pre-migration layout: the account thread holds the active session's checkpoint.
    await context.graph.updateState({ configurable: { thread_id: thread } }, {
      turns: legacy, traceSession: legacySession, traceTurn: 28,
    }, 'finalize');
    // The first account access migrates the legacy turns into the archive and makes them recoverable.
    const migrated = await service.page(account);
    expect(migrated.sessionId).toBe(legacySession);
    expect(migrated.turns).toEqual(legacy);
    expect((await service.read(account)).turns).toEqual(legacy);
    // The model window still shrinks to the recent turns on the next send.
    const current = await service.send(account, message, async () => {});
    expect(chat.mock.calls[0][0].messages).toHaveLength(9);
    expect(summarize.mock.calls[0][1]).toHaveLength(2);
    expect((await service.page(account)).turns).toEqual([...legacy.slice(1), current]);
  } finally { await service.onModuleDestroy(); }
});

(database ? it : it.skip)('stores raw PostgreSQL history without TTL and restores compressed memory when checkpoints are removed', async () => {
  const prior = process.env.TRIP_CHAT_DATABASE_URL;
  process.env.TRIP_CHAT_DATABASE_URL = database!;
  const { service, summarize } = setup();
  const next = setup();
  const pool = new Pool({ connectionString: database });
  const account = randomUUID();
  const thread = createHash('sha256').update(`suixinfei-trip-conversation-v1:${account}`).digest('hex');
  const reserve = jest.fn();
  const all = [];
  try {
    await Promise.all([service.read(account), next.service.read(account)]);
    for (let n = 1; n <= 8; n++) all.push(await service.send(account, { id: `pg-${n}`, text: `合成持久历史 ${n}` }, reserve));
    const sessionId = (await service.page(account)).sessionId!;
    const sessionThread = createHash('sha256').update(`suixinfei-trip-conversation-session-v1:${thread}:${sessionId}`).digest('hex');
    const config = { configurable: { thread_id: sessionThread } };
    const saver = new PostgresSaver(pool, undefined, { schema: 'trip_chat' });
    expect((await saver.getTuple(config))?.checkpoint.channel_values.turns).toEqual(all.slice(-5));
    const stored = await pool.query('SELECT value FROM trip_chat.conversation_turns WHERE thread_id = $1 ORDER BY sequence', [thread]);
    expect(stored.rows.map(row => row.value)).toEqual(all);
    expect((await pool.query("SELECT key FROM trip_chat.store WHERE namespace_path LIKE $1", [`trip%:${thread}%`])).rows).toEqual([]);
    expect(summarize).toHaveBeenCalledTimes(3);
    expect((await saver.getTuple(config))?.checkpoint.channel_values.summaryThrough).toEqual({ sequence: 3, messageId: 'pg-3' });
    expect((await pool.query('SELECT value FROM trip_chat.conversation_sessions WHERE thread_id = $1', [thread])).rows[0].value.summaryThrough)
      .toEqual({ sequence: 3, messageId: 'pg-3' });
    await saver.deleteThread(sessionThread);
    expect(await saver.getTuple(config)).toBeUndefined();
    expect((await next.service.read(account)).turns).toEqual(all);
    expect(next.chat).not.toHaveBeenCalled();
    expect((await saver.getTuple(config))?.checkpoint.channel_values.turns).toEqual(all.slice(-5));
    expect((await saver.getTuple(config))?.checkpoint.channel_values.summaryThrough).toEqual({ sequence: 3, messageId: 'pg-3' });
    await expect(next.service.send(account, all[0].message, reserve)).resolves.toEqual(all[0]);
    expect(reserve).toHaveBeenCalledTimes(8);
    await next.service.send(account, { id: 'pg-9', text: '沿用需求继续' }, reserve);
    expect(next.chat.mock.calls[0][0]).toMatchObject({ summary: expect.stringContaining('用户希望周末'), previous: { origin: '上海', card: '666' } });
    expect(next.chat.mock.calls[0][0].messages).toHaveLength(9);
    await next.service.reset(account);
    expect((await service.read(account)).turns).toEqual([]);
    expect((await service.sessions(account)).sessions).toHaveLength(1);
  } finally {
    await Promise.all([service.onModuleDestroy(), next.service.onModuleDestroy(), pool.end()]);
    if (prior === undefined) delete process.env.TRIP_CHAT_DATABASE_URL;
    else process.env.TRIP_CHAT_DATABASE_URL = prior;
  }
});

(database ? it : it.skip)('persists personal preferences across instances while keeping them out of business-history Store namespaces', async () => {
  const prior = process.env.TRIP_CHAT_DATABASE_URL;
  process.env.TRIP_CHAT_DATABASE_URL = database!;
  const first = setup();
  const next = setup();
  const pool = new Pool({ connectionString: database });
  const account = randomUUID();
  const thread = first.service['config'](account).configurable.thread_id;
  first.chat.mockReset().mockResolvedValue({ text: '已记住', memoryChanges: { origin: '上海', card: '666' } });
  next.chat.mockReset().mockResolvedValueOnce({ text: '按偏好查询' })
    .mockResolvedValueOnce({ text: '其他账号' })
    .mockResolvedValueOnce({ text: '已忘记', memoryChanges: { origin: null, card: null } })
    .mockResolvedValue({ text: '没有偏好' });
  try {
    const saved = await first.service.send(account, { id: 'remember', text: '记住上海出发和666卡' }, async () => {});
    expect(saved.reply).not.toHaveProperty('memoryChanges');
    await first.service.reset(account);
    await next.service.send(account, { id: 'recall', text: '找个周末' }, async () => {});
    expect(next.chat.mock.calls[0][0]).toMatchObject({ personalMemory: { origin: '上海', card: '666' } });
    expect(next.chat.mock.calls[0][0].messages).toHaveLength(1);
    const records = await pool.query('SELECT namespace_path, key, value, expires_at FROM trip_chat.store WHERE namespace_path = $1', [`tripusers:${thread}`]);
    expect(records.rows).toEqual([{ namespace_path: `tripusers:${thread}`, key: 'preferences', value: { origin: '上海', card: '666' }, expires_at: null }]);
    await next.service.send(randomUUID(), { id: 'other', text: '找个周末' }, async () => {});
    expect(next.chat.mock.calls[1][0]).not.toHaveProperty('personalMemory');
    await next.service.send(account, { id: 'forget', text: '忘记我的全部偏好' }, async () => {});
    await next.service.reset(account);
    await next.service.send(account, { id: 'fresh', text: '找个周末' }, async () => {});
    expect(next.chat.mock.calls[3][0]).not.toHaveProperty('personalMemory');
    expect((await pool.query('SELECT key FROM trip_chat.store WHERE namespace_path = $1', [`tripusers:${thread}`])).rows).toEqual([]);
    expect((await next.service.sessions(account)).sessions).toHaveLength(3);
  } finally {
    await Promise.all([first.service.onModuleDestroy(), next.service.onModuleDestroy(), pool.end()]);
    if (prior === undefined) delete process.env.TRIP_CHAT_DATABASE_URL;
    else process.env.TRIP_CHAT_DATABASE_URL = prior;
  }
});

(database ? it : it.skip)('settles a committed-but-unacknowledged preference in another PostgreSQL instance before forgetting it', async () => {
  const prior = process.env.TRIP_CHAT_DATABASE_URL;
  process.env.TRIP_CHAT_DATABASE_URL = database!;
  const first = setup();
  const next = setup();
  const account = randomUUID();
  const remember = { id: 'pg-ambiguous-memory', text: '记住上海出发' };
  const reserve = jest.fn();
  first.chat.mockReset().mockResolvedValue({ text: '已记住', memoryChanges: { origin: '上海' } });
  next.chat.mockReset().mockResolvedValue({ text: '已忘记', memoryChanges: { origin: null } });
  const put = PostgresStore.prototype.put;
  const fault = jest.spyOn(PostgresStore.prototype, 'put').mockImplementationOnce(async function (...args) {
    await put.apply(this, args);
    throw new Error('synthetic PostgreSQL response loss after commit');
  });
  try {
    await expect(first.service.send(account, remember, reserve)).rejects.toMatchObject({ status: 503 });
    await next.service.send(account, { id: 'pg-forget', text: '忘记出发地' }, reserve);
    await expect(first.service.send(account, remember, reserve)).resolves.toMatchObject({ reply: { text: '已记住' } });
    expect(first.chat).toHaveBeenCalledTimes(1);
    expect(next.chat).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledTimes(2);
    const context = await first.service['getStore']();
    expect(await context.personal.read(first.service['config'](account).configurable.thread_id)).toEqual({});
    expect((await first.service.page(account)).turns).toHaveLength(2);
  } finally {
    fault.mockRestore();
    await Promise.all([first.service.onModuleDestroy(), next.service.onModuleDestroy()]);
    if (prior === undefined) delete process.env.TRIP_CHAT_DATABASE_URL;
    else process.env.TRIP_CHAT_DATABASE_URL = prior;
  }
});

(database ? it : it.skip)('restores a PostgreSQL checkpoint in a new service instance', async () => {
  const prior = process.env.TRIP_CHAT_DATABASE_URL;
  process.env.TRIP_CHAT_DATABASE_URL = database!;
  const { service, chat } = setup();
  chat.mockReset().mockResolvedValue({ text: '仅为航班候选', unverifiedConstraints: ['不下雨'] });
  const next = setup();
  const account = randomUUID();
  try {
    const saved = await service.send(account, message, async () => {});
    await expect(next.service.read(account)).resolves.toEqual({ turns: [saved] });
    expect(next.chat).not.toHaveBeenCalled();
    await next.service.send(account, { id: 'turn-2', text: '返程晚一点' }, async () => {});
    expect(next.chat.mock.calls[0][1]).toEqual({ ...chat.mock.calls[0][1], turn: 2 });
    expect(next.chat.mock.calls[0][0]).toMatchObject({ unverifiedConstraints: ['不下雨'] });
    await next.service.reset(account);
    await expect(service.read(account)).resolves.toEqual({ turns: [] });
  } finally {
    await Promise.all([service.onModuleDestroy(), next.service.onModuleDestroy()]);
    if (prior === undefined) delete process.env.TRIP_CHAT_DATABASE_URL;
    else process.env.TRIP_CHAT_DATABASE_URL = prior;
  }
});

describe('multi-node graph checkpoints', () => {
  const criteria = {
    origin: '上海', destination: null, startDate: '2026-12-01', endDate: '2026-12-25',
    card: '666', maxTransfers: 0, maxLeaveDays: 0, minStayHours: 30, maxStayHours: null,
    departureWeekday: 5, arrivalWeekday: 0, departAfter: '18:00', arriveBefore: '22:00', unresolved: [],
  };

  function realAgent(invokeChat: jest.Mock) {
    const planner = {
      search: jest.fn().mockResolvedValue({ coverage: 'full', crawledAt: null,
        range: { minDate: '2026-12-01', maxDate: '2026-12-25' },
        destinations: [{ city: '长沙', departDate: '2026-12-11', returnDate: '2026-12-13',
          stayMinutes: 1920, leaveDays: 0, travelMinutes: 240 }] }),
      getCoverage: jest.fn().mockResolvedValue({ range: { minDate: '2026-12-01', maxDate: '2027-01-05' },
        crawledAt: null, total: 1, today: '2026-12-22' }),
    };
    const agent = new TripAgentService(planner as never, { enabled: () => true, invokeChat } as never);
    return { agent, planner };
  }

  it('writes one checkpoint per model step and per tool call', async () => {
    const invokeChat = jest.fn()
      .mockResolvedValueOnce(new AIMessage({ content: '', tool_calls: [
        { id: 'cov', name: 'get_flight_data_coverage', args: {} },
        { id: 'cal', name: 'get_travel_calendar', args: { startDate: '2026-11-13', endDate: '2026-11-16', departTime: '18:00', arriveTime: '07:59' } },
      ] }))
      .mockResolvedValueOnce(new AIMessage({ content: '当前快照可用，且无需请假。', response_metadata: { finish_reason: 'stop' } }));
    const { agent } = realAgent(invokeChat);
    const service = new TripConversationService(agent);
    const account = randomUUID();
    try {
      const saved = await service.send(account, { id: 'steps', text: '数据覆盖到哪天？需要请假吗？' }, async () => {});
      expect(saved.reply.text).toBe('当前快照可用，且无需请假。');
      expect(invokeChat).toHaveBeenCalledTimes(2);
      const context = await service['getStore']();
      const config = service['sessionConfig'](account, (await service.page(account)).sessionId!);
      const snapshots = [];
      for await (const snap of context.graph.getStateHistory(config)) snapshots.push(snap);
      const steps = snapshots.filter(snap => snap.values.exec != null).reverse()
        .map(snap => [snap.next.join(','), snap.values.exec!.round, snap.values.exec!.pendingTools.length, Boolean(snap.values.exec!.final)]);
      expect(steps).toEqual([
        ['model', 0, 0, false],
        ['tool', 1, 2, false],
        ['tool', 1, 1, false],
        ['model', 1, 0, false],
        ['finalize', 2, 0, true],
      ]);
      const latest = await context.graph.getState(config);
      expect(latest.next).toEqual([]);
      expect(latest.values.exec).toBeNull();
      expect(latest.values.turns).toHaveLength(1);
    } finally { await service.onModuleDestroy(); }
  });

  it('resumes an interrupted turn from its last completed checkpoint step', async () => {
    const query = { ...criteria, excludeDestinations: ['北京'] };
    const invokeChat = jest.fn()
      .mockResolvedValueOnce(new AIMessage({ content: '', tool_calls: [{ id: 'find', name: 'search_round_trips', args: query }] }))
      .mockRejectedValueOnce(new Error('synthetic model outage after tool'))
      .mockResolvedValueOnce(new AIMessage({ content: '已按有效日期重新查询。', response_metadata: { finish_reason: 'stop' } }));
    const { agent, planner } = realAgent(invokeChat);
    const service = new TripConversationService(agent);
    const account = randomUUID();
    const input = { id: 'resume-1', text: '上海出发' };
    try {
      await expect(service.send(account, input, async () => {})).rejects.toMatchObject({ status: 502 });
      expect(planner.search).toHaveBeenCalledTimes(1);
      expect(invokeChat).toHaveBeenCalledTimes(2);
      const context = await service['getStore']();
      const accountKey = service['config'](account).configurable.thread_id;
      const sessionId = await context.archive.current(accountKey);
      const config = service['sessionConfig'](account, sessionId!);
      const crashed = await context.graph.getState(config);
      expect(crashed.next).toEqual(['model']);
      expect(crashed.values.exec?.round).toBe(1);
      expect(crashed.values.exec?.pendingTools).toEqual([]);
      const saved = await service.send(account, input, async () => {});
      expect(saved.reply.text).toContain('找到 1 个符合条件的方案：长沙');
      expect(saved.reply.text).toContain('已按有效日期重新查询。');
      expect(planner.search).toHaveBeenCalledTimes(1);
      expect(invokeChat).toHaveBeenCalledTimes(3);
      const resumedMessages = invokeChat.mock.calls[2][0] as { getType: () => string; tool_call_id?: string }[];
      expect(resumedMessages.some(message => message.getType() === 'tool' && message.tool_call_id === 'find')).toBe(true);
      expect((await service.read(account)).turns).toHaveLength(1);
      expect((await context.graph.getState(config)).next).toEqual([]);
    } finally { await service.onModuleDestroy(); }
  });

  it('discards a stale interrupted turn when a different message arrives', async () => {
    const query = { ...criteria, excludeDestinations: ['北京'] };
    const invokeChat = jest.fn()
      .mockResolvedValueOnce(new AIMessage({ content: '', tool_calls: [{ id: 'find', name: 'search_round_trips', args: query }] }))
      .mockRejectedValueOnce(new Error('synthetic model outage after tool'))
      .mockResolvedValueOnce(new AIMessage({ content: '新的回答', response_metadata: { finish_reason: 'stop' } }));
    const { agent, planner } = realAgent(invokeChat);
    const service = new TripConversationService(agent);
    const account = randomUUID();
    try {
      await expect(service.send(account, { id: 'old-1', text: '上海出发' }, async () => {})).rejects.toMatchObject({ status: 502 });
      const saved = await service.send(account, { id: 'new-1', text: '换个问题' }, async () => {});
      expect(saved.reply).toEqual({ text: '新的回答' });
      expect(planner.search).toHaveBeenCalledTimes(1);
      expect(invokeChat).toHaveBeenCalledTimes(3);
      const freshMessages = invokeChat.mock.calls[2][0] as { getType: () => string; content?: unknown }[];
      expect(freshMessages.map(message => message.getType())).toEqual(['system', 'human']);
      expect(String(freshMessages.at(-1)?.content)).toBe('换个问题');
      const turns = (await service.read(account)).turns;
      expect(turns).toHaveLength(1);
      expect(turns[0].message.text).toBe('换个问题');
    } finally { await service.onModuleDestroy(); }
  });
});

