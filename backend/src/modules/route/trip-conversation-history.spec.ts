import { randomUUID } from 'node:crypto';
import { InMemoryStore } from '@langchain/langgraph';
import type { Pool } from 'pg';
import { TripConversationHistory, type ConversationMemory, type ConversationTurn } from './trip-conversation-history';

const turn = (n: number): ConversationTurn => ({ message: { id: `message-${n}`, text: `合成请求 ${n}` }, reply: { text: `合成回答 ${n}` } });
function memory(session: string, turns: ConversationTurn[], count = turns.length): ConversationMemory {
  return { traceSession: session, traceTurn: count, historyCount: count, turns, summary: '旅行摘要' };
}

it('keeps graph-internal pending memory instructions out of business session headers', async () => {
  const history = new TripConversationHistory();
  const thread = randomUUID();
  const session = randomUUID();
  await history.save(thread, { ...memory(session, [turn(1)]), pendingMemory: { origin: '不应写入业务头' } } as ConversationMemory);
  expect(await history.header(thread, session)).not.toHaveProperty('pendingMemory');
});

it('does not silently swallow unique-sequence conflicts while saving new completed turns', async () => {
  const query = jest.fn().mockResolvedValue({ rows: [] });
  const release = jest.fn();
  const history = new TripConversationHistory({ connect: async () => ({ query, release }) } as unknown as Pool);
  await history.save(randomUUID(), memory(randomUUID(), [turn(1)]));
  const insert = query.mock.calls.find(([sql]) => sql.includes('INSERT INTO trip_chat.conversation_turns'));
  expect(insert).toBeDefined();
  expect(insert![0]).not.toContain('DO NOTHING');
  expect(query.mock.calls[0][0]).toBe('BEGIN');
  expect(query.mock.calls.at(-1)![0]).toBe('COMMIT');
  expect(release).toHaveBeenCalledTimes(1);
});

it('provides a separately invoked transactional legacy cleanup operation', async () => {
  const query = jest.fn().mockResolvedValue({ rows: [{ name: 'trip_chat.store' }] });
  const release = jest.fn();
  const history = new TripConversationHistory({ connect: async () => ({ query, release }) } as unknown as Pool);
  const thread = randomUUID();
  await history.purgeLegacy(thread);
  const deletion = query.mock.calls.find(([sql]) => sql.includes('DELETE FROM trip_chat.store'));
  expect(deletion?.[1]).toEqual([thread, `tripconversations:${thread}`, `tripturns:${thread}:`, `tripmessages:${thread}:`, `tripplans:${thread}:`]);
  expect(query.mock.calls[0][0]).toBe('BEGIN');
  expect(query.mock.calls.at(-1)![0]).toBe('COMMIT');
  expect(release).toHaveBeenCalledTimes(1);
});

it('rolls back legacy cleanup when deletion fails', async () => {
  const failure = new Error('synthetic cleanup failure');
  const query = jest.fn().mockImplementation(async (sql: string) => {
    if (sql.includes('DELETE FROM trip_chat.store')) throw failure;
    return { rows: [{ name: 'trip_chat.store' }] };
  });
  const release = jest.fn();
  const history = new TripConversationHistory({ connect: async () => ({ query, release }) } as unknown as Pool);
  await expect(history.purgeLegacy(randomUUID())).rejects.toBe(failure);
  expect(query.mock.calls.at(-1)![0]).toBe('ROLLBACK');
  expect(query.mock.calls.some(([sql]) => sql === 'COMMIT')).toBe(false);
  expect(release).toHaveBeenCalledTimes(1);
});

it('keeps complete raw history outside LangGraph Store while the working window shrinks', async () => {
  const put = jest.spyOn(InMemoryStore.prototype, 'put');
  const history = new TripConversationHistory();
  const thread = randomUUID();
  const session = randomUUID();
  const all = Array.from({ length: 28 }, (_, n) => turn(n + 1));
  try {
    for (let n = 1; n <= all.length; n++) await history.save(thread, memory(session, all.slice(Math.max(0, n - 5), n), n));
    expect(history).not.toHaveProperty('store');
    expect(put).not.toHaveBeenCalled();
    expect(await history.current(thread)).toBe(session);
    expect((await history.page(thread, session)).turns).toEqual(all.slice(8));
    expect(await history.page(thread, session, 9)).toMatchObject({ turns: all.slice(0, 8), hasMore: false, before: null });
    expect(await history.find(thread, session, 'message-1')).toEqual(all[0]);
    expect(await history.header(thread, session)).toMatchObject({ historyCount: 28, summary: '旅行摘要', first: 1 });
    await expect(history.page(randomUUID(), session)).rejects.toMatchObject({ status: 404 });
    await history.detach(thread);
    expect(await history.current(thread)).toBeNull();
    expect((await history.page(thread, session)).turns).toHaveLength(20);
  } finally { put.mockRestore(); }
});

it('retains custom metadata during continuation and isolates directory filtering and pagination', async () => {
  const history = new TripConversationHistory();
  const thread = randomUUID();
  const session = randomUUID();
  await history.save(thread, memory(session, [turn(1)]));
  await history.updateSession(thread, session, { title: '海岛周末', group: '海边', archived: true });
  await history.save(thread, memory(session, [turn(1), turn(2)]));
  expect(await history.header(thread, session)).toMatchObject({ title: '海岛周末', group: '海边', archived: true });
  for (let n = 0; n < 22; n++) await history.save(thread, memory(randomUUID(), [turn(1)]));
  expect((await history.sessions(thread, 0)).sessions).toHaveLength(20);
  expect((await history.sessions(thread, 20)).sessions).toHaveLength(3);
  expect((await history.sessions(thread, 0, { q: '海岛', group: '海边', archived: true })).sessions).toMatchObject([{ id: session }]);
  expect((await history.sessions(thread, 0, { archived: false, q: '海岛' })).sessions).toEqual([]);
  expect((await history.sessions(randomUUID(), 0)).sessions).toEqual([]);
  await history.purge(thread, session);
  await expect(history.page(thread, session)).rejects.toMatchObject({ status: 404 });
});

it('saves candidate drafts idempotently and enforces optimistic revisions', async () => {
  const history = new TripConversationHistory();
  const thread = randomUUID();
  const session = randomUUID();
  const candidate = {
    message: { id: 'candidate', text: '合成行程' },
    reply: { text: '候选', criteria: { origin: '上海' }, unverifiedConstraints: ['天气未核验'],
      results: { destinations: [{ city: '长沙' }], crawledAt: '2026-12-10T01:00:00Z' } },
  } as ConversationTurn;
  await history.save(thread, memory(session, [candidate]));
  const plan = await history.savePlan(thread, session, 'candidate', '长沙');
  expect(await history.savePlan(thread, session, 'candidate', '长沙')).toEqual(plan);
  expect((await history.plans(thread, session)).plans).toEqual([plan]);
  expect(await history.updatePlan(thread, session, plan.id, { revision: 1, title: '备选', notes: '自查天气' })).toMatchObject({ revision: 2, title: '备选', notes: '自查天气' });
  await expect(history.updatePlan(thread, session, plan.id, { revision: 1, title: '旧版本' })).rejects.toMatchObject({ status: 409 });
  await expect(history.savePlan(thread, session, 'candidate', '北京')).rejects.toMatchObject({ status: 400 });
  await history.purge(thread, session);
  await expect(history.plans(thread, session)).rejects.toMatchObject({ status: 404 });
});
