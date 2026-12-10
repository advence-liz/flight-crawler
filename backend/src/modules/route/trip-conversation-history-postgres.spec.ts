import { randomUUID } from 'node:crypto';
import { PostgresStore } from '@langchain/langgraph-checkpoint-postgres/store';
import { Pool } from 'pg';
import { TripConversationHistory, type ConversationMemory, type ConversationTurn } from './trip-conversation-history';

const database = process.env.TEST_TRIP_AI_DATABASE_URL;
const criteria: ConversationMemory['previous'] = {
  origin: '上海', destination: null, startDate: null, endDate: null, card: null, maxTransfers: 0,
  maxLeaveDays: null, minStayHours: null, maxStayHours: null, departureWeekday: null, arrivalWeekday: null,
  departAfter: null, arriveBefore: null, unresolved: [],
};
const turn = (n: number): ConversationTurn => ({ message: { id: `message-${n}`, text: `原始请求 ${n}` }, reply: { text: `原始回答 ${n}` } });
const memory = (session: string, turns: ConversationTurn[], count = turns.length): ConversationMemory => ({
  traceSession: session, traceTurn: count, historyCount: count, turns, summary: '原有滚动摘要', previous: criteria,
});

(database ? describe : describe.skip)('business conversation history on isolated PostgreSQL', () => {
  let pool: Pool;
  let legacy: PostgresStore;
  let history: TripConversationHistory;
  beforeAll(async () => {
    const url = new URL(database!);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname !== '/flight_regression_test' || url.search) {
      throw new Error('History integration tests require the disposable loopback flight_regression_test database');
    }
    pool = new Pool({ connectionString: database, max: 5, connectionTimeoutMillis: 1000, statement_timeout: 10000 });
    history = new TripConversationHistory(pool);
    await history.setup();
    legacy = new PostgresStore({ connectionOptions: { connectionString: database, max: 2 }, schema: 'trip_chat', ensureTables: false });
    legacy['core'].pool.on('error', () => {});
    await legacy.setup();
  });
  afterAll(async () => { await legacy?.stop(); await pool?.end(); });

  async function seed(thread: string, session: string, count = 28, active: string | null = session) {
    const all = Array.from({ length: count }, (_, index) => turn(index + 1));
    const header = { traceSession: session, traceTurn: count, historyCount: count, summary: '原有滚动摘要', previous: criteria,
      first: 1, title: '原有海岛会话', group: '周末', archived: true };
    const createdAt = '2026-10-01T01:00:00.000Z';
    const updatedAt = '2026-11-01T02:00:00.000Z';
    const put = async (namespace: string, key: string, value: unknown) => pool.query(`
      INSERT INTO trip_chat.store (namespace_path, key, value, created_at, updated_at)
      VALUES ($1, $2, $3::jsonb, $4, $5)`, [namespace, key, JSON.stringify(value), createdAt, updatedAt]);
    await put(`tripconversations:${thread}`, session, header);
    for (const [n, value] of all.entries()) await put(`tripturns:${thread}:${session}`, String(n + 1), value);
    const plan = { id: 'legacy-plan', title: '原有草案', revision: 3, notes: '保留备注', createdAt, updatedAt };
    await put(`tripplans:${thread}:${session}`, 'legacy-plan', plan);
    await put('tripactive', thread, { sessionId: active });
    return { all, header, plan, createdAt, updatedAt };
  }

  it('persists every raw turn without Store writes and restores pagination and message deduplication in another instance', async () => {
    const thread = randomUUID();
    const session = randomUUID();
    const all = Array.from({ length: 28 }, (_, index) => turn(index + 1));
    for (let n = 1; n <= all.length; n++) await history.save(thread, memory(session, all.slice(Math.max(0, n - 5), n), n));
    await history.save(thread, memory(session, all.slice(-5), all.length));
    const restored = new TripConversationHistory(pool);
    expect(await restored.current(thread)).toBe(session);
    expect((await restored.page(thread, session)).turns).toEqual(all.slice(8));
    expect((await restored.page(thread, session, 9)).turns).toEqual(all.slice(0, 8));
    expect(await restored.find(thread, session, 'message-1')).toEqual(all[0]);
    expect((await pool.query('SELECT 1 FROM trip_chat.conversation_turns WHERE thread_id = $1', [thread])).rows).toHaveLength(28);
    expect((await pool.query('SELECT 1 FROM trip_chat.store WHERE namespace_path = $1 OR namespace_path = $2', [`tripconversations:${thread}`, `tripturns:${thread}:${session}`])).rows).toHaveLength(0);
    await expect(restored.page(randomUUID(), session)).rejects.toMatchObject({ status: 404 });
  });

  it('migrates all legacy raw turns, drafts, metadata and original timestamps atomically without changing Store', async () => {
    const thread = randomUUID();
    const session = randomUUID();
    const seeded = await seed(thread, session);
    const namespaces = [`tripconversations:${thread}`, `tripturns:${thread}:${session}`, `tripplans:${thread}:${session}`];
    const snapshot = () => pool.query('SELECT * FROM trip_chat.store WHERE namespace_path = ANY($1::text[]) OR (namespace_path = $2 AND key = $3) ORDER BY namespace_path, key', [namespaces, 'tripactive', thread]);
    const before = (await snapshot()).rows;
    expect((await legacy.get(['tripconversations', thread], session))?.value).toEqual(seeded.header);
    await history.migrate(thread);
    expect(await history.current(thread)).toBe(session);
    expect(await history.header(thread, session)).toEqual(seeded.header);
    expect((await history.page(thread, session, undefined, 100)).turns).toEqual(seeded.all);
    expect((await history.page(thread, session)).session).toMatchObject({ title: seeded.header.title, group: '周末', archived: true, createdAt: seeded.createdAt, updatedAt: seeded.updatedAt });
    expect((await history.plans(thread, session)).plans).toEqual([seeded.plan]);
    await history.updateSession(thread, session, { title: '迁移后改名', archived: false });
    await history.migrate(thread);
    expect(await history.header(thread, session)).toMatchObject({ title: '迁移后改名', archived: false });
    expect((await snapshot()).rows).toEqual(before);
    expect((await history.sessions(randomUUID(), 0)).sessions).toEqual([]);
    await history.detach(thread);
    await history.migrate(thread);
    expect(await history.current(thread)).toBeNull();
    expect((await history.page(thread, session, undefined, 100)).turns).toEqual(seeded.all);
  });

  it('recovers orphan completed tail turns and their latest explicit criteria before appending another reply', async () => {
    const thread = randomUUID();
    const session = randomUUID();
    const seeded = await seed(thread, session, 1);
    const updatedCriteria = { ...criteria, origin: '杭州' };
    const tail = { ...turn(2), reply: { text: '已经完成的新回复', criteria: updatedCriteria, unverifiedConstraints: [] } } as ConversationTurn;
    await pool.query('INSERT INTO trip_chat.store (namespace_path, key, value) VALUES ($1, $2, $3::jsonb)', [`tripturns:${thread}:${session}`, '2', JSON.stringify(tail)]);
    await history.migrate(thread);
    expect(await history.header(thread, session)).toMatchObject({ historyCount: 2, traceTurn: 2, previous: updatedCriteria, unverifiedConstraints: [] });
    expect((await history.page(thread, session)).turns).toEqual([...seeded.all, tail]);
    expect((await history.page(thread, session)).session).toMatchObject({ createdAt: seeded.createdAt, updatedAt: seeded.updatedAt });
    const third = turn(3);
    await history.save(thread, { ...memory(session, [tail, third], 3), previous: updatedCriteria, unverifiedConstraints: [] });
    expect(await history.find(thread, session, third.message.id)).toEqual(third);
    expect((await history.page(thread, session)).turns).toEqual([...seeded.all, tail, third]);
  });

  it('recovers each tail field from its most recent explicit turn rather than only from the final turn', async () => {
    const thread = randomUUID();
    const session = randomUUID();
    await seed(thread, session, 1);
    const updatedCriteria = { ...criteria, origin: '杭州' };
    const tails = [
      { ...turn(2), reply: { text: '更新条件', criteria: updatedCriteria, unverifiedConstraints: ['天气未核实'] } },
      { ...turn(3), reply: { text: '清空待核实条件', unverifiedConstraints: [] } },
      turn(4),
    ];
    for (const [index, value] of tails.entries()) await pool.query('INSERT INTO trip_chat.store (namespace_path, key, value) VALUES ($1, $2, $3::jsonb)', [`tripturns:${thread}:${session}`, String(index + 2), JSON.stringify(value)]);
    await history.migrate(thread);
    expect(await history.header(thread, session)).toMatchObject({ historyCount: 4, traceTurn: 4, previous: updatedCriteria, unverifiedConstraints: [] });
    expect((await history.page(thread, session)).turns).toHaveLength(4);
  });

  it('fails loudly and rolls back when a new turn would overwrite an orphan business sequence', async () => {
    const thread = randomUUID();
    const session = randomUUID();
    await history.save(thread, memory(session, [turn(1)]));
    await pool.query('INSERT INTO trip_chat.conversation_turns (thread_id, session_id, sequence, message_id, value) VALUES ($1, $2, 2, $3, $4::jsonb)', [thread, session, 'orphan', JSON.stringify({ ...turn(2), message: { id: 'orphan', text: '已完成的旧回复' } })]);
    await expect(history.save(thread, memory(session, [turn(2)], 2))).rejects.toMatchObject({ code: '23505' });
    expect(await history.header(thread, session)).toMatchObject({ historyCount: 1, traceTurn: 1 });
    expect(await history.find(thread, session, 'message-2')).toBeUndefined();
    expect(await history.find(thread, session, 'orphan')).toBeDefined();
  });

  it('purges only the selected thread legacy copies and leaves migrated history and other threads intact', async () => {
    const thread = randomUUID();
    const session = randomUUID();
    const sibling = `${thread}extra`;
    const siblingSession = randomUUID();
    await seed(thread, session, 1);
    await seed(sibling, siblingSession, 1);
    await legacy.put(['tripmessages', thread, session], 'message-1', { sequence: 1 }, false);
    await legacy.put(['tripmessages', sibling, siblingSession], 'message-1', { sequence: 1 }, false);
    await history.migrate(thread);
    await history.purgeLegacy(thread);
    const read = async (account: string, conversation: string) => Promise.all([
      legacy.get(['tripconversations', account], conversation), legacy.get(['tripturns', account, conversation], '1'),
      legacy.get(['tripplans', account, conversation], 'legacy-plan'), legacy.get(['tripmessages', account, conversation], 'message-1'), legacy.get(['tripactive'], account),
    ]);
    expect((await read(thread, session)).every(value => value === null)).toBe(true);
    expect((await read(sibling, siblingSession)).every(value => value !== null)).toBe(true);
    expect((await history.page(thread, session)).turns).toEqual([turn(1)]);
    await history.purgeLegacy(thread);
    expect(await history.current(thread)).toBe(session);
  });

  it('migrates without reacquiring the account advisory lock held by its caller', async () => {
    const thread = randomUUID();
    const session = randomUUID();
    await seed(thread, session, 1);
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [thread]);
      await history.migrate(thread);
      expect(await history.current(thread)).toBe(session);
    } finally { await lock.query('ROLLBACK'); lock.release(); }
  });

  it('preserves already-existing business rows during migration and records detached or empty threads once', async () => {
    const thread = randomUUID();
    const session = randomUUID();
    await seed(thread, session, 1, null);
    const newer = { ...turn(1), reply: { text: '新的业务档案' } };
    await history.save(thread, memory(session, [newer]));
    await history.updateSession(thread, session, { title: '新业务标题' });
    await pool.query('DELETE FROM trip_chat.conversation_active WHERE thread_id = $1', [thread]);
    await history.migrate(thread);
    expect(await history.header(thread, session)).toMatchObject({ title: '新业务标题' });
    expect(await history.find(thread, session, 'message-1')).toEqual(newer);
    expect(await history.current(thread)).toBeNull();
    const empty = randomUUID();
    await history.migrate(empty);
    await history.migrate(empty);
    expect(await history.current(empty)).toBeNull();
    expect((await pool.query('SELECT 1 FROM trip_chat.conversation_active WHERE thread_id = $1', [empty])).rows).toHaveLength(1);
  });

  it('rolls back session, raw turns and active marker together on a duplicate message failure', async () => {
    const thread = randomUUID();
    const previous = randomUUID();
    await history.save(thread, memory(previous, [turn(1)]));
    const session = randomUUID();
    await expect(history.save(thread, memory(session, [turn(1), turn(1)]))).rejects.toMatchObject({ code: '23505' });
    expect(await history.header(thread, session)).toBeUndefined();
    expect(await history.find(thread, session, 'message-1')).toBeUndefined();
    expect(await history.current(thread)).toBe(previous);
  });

  it('rolls back a failed legacy migration without marking it complete', async () => {
    const thread = randomUUID();
    const session = randomUUID();
    await seed(thread, session, 1);
    await pool.query('INSERT INTO trip_chat.store (namespace_path, key, value) VALUES ($1, $2, $3::jsonb)', [`tripturns:${thread}:${session}`, '2', JSON.stringify({ message: { text: '缺少消息标识' }, reply: { text: '合成损坏输入' } })]);
    await expect(history.migrate(thread)).rejects.toMatchObject({ code: '23502' });
    expect(await history.header(thread, session)).toBeUndefined();
    expect(await history.current(thread)).toBeUndefined();
    expect((await pool.query('SELECT 1 FROM trip_chat.conversation_turns WHERE thread_id = $1', [thread])).rows).toHaveLength(0);
  });

  it('supports directory filters and atomically rejects one of two concurrent draft revisions', async () => {
    const thread = randomUUID();
    const session = randomUUID();
    const candidate = { message: { id: 'candidate', text: '上海往返长沙' }, reply: { text: '候选', criteria: { origin: '上海' }, results: { destinations: [{ city: '长沙' }], crawledAt: null } } } as ConversationTurn;
    await history.save(thread, memory(session, [candidate]));
    await history.updateSession(thread, session, { title: '海岛备选', group: '周末', archived: true });
    for (let n = 0; n < 22; n++) await history.save(thread, memory(randomUUID(), [turn(1)]));
    expect((await history.sessions(thread, 0)).sessions).toHaveLength(20);
    expect((await history.sessions(thread, 20)).sessions).toHaveLength(3);
    expect((await history.sessions(thread, 0, { q: '海岛', archived: true, group: '周末' })).sessions).toMatchObject([{ id: session }]);
    expect((await history.sessions(thread, 0, { q: '海岛', archived: false })).sessions).toHaveLength(0);
    const plan = await history.savePlan(thread, session, 'candidate', '长沙');
    expect(await history.savePlan(thread, session, 'candidate', '长沙')).toEqual(plan);
    const revisions = await Promise.allSettled([
      history.updatePlan(thread, session, plan.id, { revision: 1, title: '修改一' }),
      new TripConversationHistory(pool).updatePlan(thread, session, plan.id, { revision: 1, title: '修改二' }),
    ]);
    expect(revisions.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(revisions.find(item => item.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    expect((await history.plans(thread, session)).plans[0].revision).toBe(2);
    await history.purge(thread, session);
    expect(await history.find(thread, session, 'candidate')).toBeUndefined();
    expect((await pool.query('SELECT 1 FROM trip_chat.conversation_plans WHERE thread_id = $1 AND session_id = $2', [thread, session])).rows).toHaveLength(0);
  });
});
