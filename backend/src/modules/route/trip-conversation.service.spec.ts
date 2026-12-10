import { createHash, randomUUID } from 'node:crypto';
import { InMemoryStore } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { PostgresStore } from '@langchain/langgraph-checkpoint-postgres/store';
import { Pool, type PoolClient } from 'pg';
import { TripAgentService } from './trip-agent.service';
import { TripConversationService } from './trip-conversation.service';

const database = process.env.TEST_TRIP_AI_DATABASE_URL;
const id = randomUUID();
const other = randomUUID();
const message = { id: 'turn-1', text: '查周末往返' };

function setup() {
  const criteria = { origin: '上海', card: '666' };
  const chat = jest.fn().mockResolvedValueOnce({ text: '找到长沙', criteria }).mockResolvedValue({ text: '已更新' });
  const summarize = jest.fn().mockResolvedValue('用户希望周末直飞往返；以最新结构化条件为准。');
  return { criteria, chat, summarize, service: new TripConversationService({ chat, summarize } as unknown as TripAgentService) };
}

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
    ] }, { ...firstTrace, turn: 2 });
    await service.send(other, message, reserve);
    expect(chat.mock.calls[2][1].sessionId).not.toBe(firstTrace.sessionId);
    await service.reset(id);
    await expect(service.read(id)).resolves.toEqual({ turns: [] });
    await expect(service.read(other)).resolves.toMatchObject({ turns: [{ message }] });
    await service.send(id, message, reserve);
    expect(chat).toHaveBeenLastCalledWith({ previous: undefined, messages: [{ role: 'user', content: message.text }] }, { sessionId: expect.any(String), turn: 1 });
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
  try {
    const context = await service['getStore']();
    const pool = (context.archive.store as PostgresStore)['core'].pool as Pool;
    expect(() => pool.emit('error', new Error('synthetic idle connection loss'))).not.toThrow();
    expect(() => service['pool']!.emit('error', new Error('synthetic idle connection loss'))).not.toThrow();
  } finally {
    await service.onModuleDestroy();
    connect.mockRestore(); saverSetup.mockRestore(); storeSetup.mockRestore();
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

it.each(['tripturns', 'tripmessages', 'tripconversations', 'tripactive'])('repairs interrupted %s writes without reserving or answering again', async namespace => {
  const { service, chat } = setup();
  const account = randomUUID();
  const reserve = jest.fn();
  const put = InMemoryStore.prototype.put;
  let failed = false;
  const fault = jest.spyOn(InMemoryStore.prototype, 'put').mockImplementation(async function (...args) {
    if (!failed && args[0][0] === namespace) { failed = true; throw new Error('synthetic archive outage'); }
    return put.apply(this, args);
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
  const put = InMemoryStore.prototype.put;
  let failed = false;
  try {
    for (let n = 1; n <= 8; n++) await service.send(account, { id: `cleanup-${n}`, text: `合成回归 ${n}` }, reserve);
    await service.send(protectedAccount, message, reserve);
    const fault = jest.spyOn(InMemoryStore.prototype, 'put').mockImplementation(async function (...args) {
      if (!failed && args[0][0] === 'tripactive' && args[2].sessionId === null) {
        failed = true; throw new Error('synthetic detach outage');
      }
      return put.apply(this, args);
    });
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

it('archives every surviving legacy checkpoint turn before shrinking the model window', async () => {
  const { service, chat, summarize } = setup();
  const account = randomUUID();
  const thread = createHash('sha256').update(`suixinfei-trip-conversation-v1:${account}`).digest('hex');
  const legacy = Array.from({ length: 20 }, (_, n) => ({ message: { id: `legacy-${n}`, text: `旧请求 ${n}` }, reply: { text: `旧回答 ${n}` } }));
  try {
    const context = await service['getStore']();
    await context.graph.updateState({ configurable: { thread_id: thread } }, {
      turns: legacy, traceSession: randomUUID(), traceTurn: 28,
    }, 'answer');
    expect((await service.read(account)).turns).toEqual(legacy);
    const current = await service.send(account, message, async () => {});
    expect(summarize.mock.calls[0][1]).toHaveLength(32);
    expect(chat.mock.calls[0][0].messages).toHaveLength(9);
    const page = await service.page(account);
    expect(page.turns).toEqual([...legacy.slice(1), current]);
    expect((await service.page(account, { before: page.before })).turns).toEqual(legacy.slice(0, 1));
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
  const config = { configurable: { thread_id: thread } };
  const reserve = jest.fn();
  const all = [];
  try {
    await Promise.all([service.read(account), next.service.read(account)]);
    for (let n = 1; n <= 8; n++) all.push(await service.send(account, { id: `pg-${n}`, text: `合成持久历史 ${n}` }, reserve));
    const saver = new PostgresSaver(pool, undefined, { schema: 'trip_chat' });
    expect((await saver.getTuple(config))?.checkpoint.channel_values.turns).toEqual(all.slice(-5));
    const stored = await pool.query('SELECT value, expires_at FROM trip_chat.store WHERE namespace_path = $1', [`tripturns:${thread}:${(await service.page(account)).sessionId}`]);
    expect(stored.rows).toHaveLength(8);
    expect(stored.rows.every(row => row.expires_at === null)).toBe(true);
    expect(summarize).toHaveBeenCalledTimes(3);
    await saver.deleteThread(thread);
    expect(await saver.getTuple(config)).toBeUndefined();
    expect((await next.service.read(account)).turns).toEqual(all);
    expect(next.chat).not.toHaveBeenCalled();
    expect((await saver.getTuple(config))?.checkpoint.channel_values.turns).toEqual(all.slice(-5));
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
