import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { TripConversationHistory, type ConversationTurn } from '../route/trip-conversation-history';
import { TripConversationService } from '../route/trip-conversation.service';
import type { TripAgentService } from '../route/trip-agent.service';
import { stepAgent } from '../route/trip-agent.fixture';
import { expireHistory } from './history-retention';
import { TripStreamJournal } from '../route/trip-stream-journal';
const database = process.env.TEST_TRIP_AI_DATABASE_URL;
if (database) { const u = new URL(database); if (u.hostname !== '127.0.0.1' || u.pathname !== '/flight_regression_test' || u.search || u.hash) throw new Error('Disposable PostgreSQL required'); }
const now = new Date('2026-12-13T00:00:00Z');
const options = { dryRun: false, days: 90, maxThreads: 50, maxTurns: 100 };
(database ? describe : describe.skip)('90-day complete history expiry with real PostgreSQL', () => {
  let pool: Pool, history: TripConversationHistory; const threads: string[] = [];
  beforeAll(async () => { pool = new Pool({ connectionString: database, max: 4, statement_timeout: 4000 }); history = new TripConversationHistory(pool); await history.setup(); });
  afterEach(async () => {
    for (const thread of threads.splice(0)) {
      await pool.query('DELETE FROM trip_chat.conversation_sessions WHERE thread_id=$1', [thread]);
      await pool.query('DELETE FROM trip_chat.conversation_active WHERE thread_id=$1', [thread]);
    }
  });
  afterAll(async () => { await pool.end(); });
  const sessionThread = (thread: string, session: string) => createHash('sha256').update(`suixinfei-trip-conversation-session-v1:${thread}:${session}`).digest('hex');
  const fixture = async (count = 28, old = 8) => {
    const thread = `history-ttl-${randomUUID()}`, session = randomUUID(); threads.push(thread);
    const turns: ConversationTurn[] = Array.from({ length: count }, (_, n) => ({ message: { id: `ttl-${n + 1}`, text: `question ${n + 1}` }, reply: { text: `reply ${n + 1}` } }));
    await history.save(thread, { turns, traceSession: session, traceTurn: count, historyCount: count });
    await pool.query("UPDATE trip_chat.conversation_turns SET recorded_at=$3 WHERE thread_id=$1 AND session_id=$2", [thread, session, now]);
    await pool.query("UPDATE trip_chat.conversation_turns SET recorded_at=$3 WHERE thread_id=$1 AND sequence<=$2", [thread, old, new Date(now.getTime() - 91 * 86400000)]);
    return { thread, session, turns };
  };
  const sweep = (dryRun = false, authorize?: () => Promise<void>) => expireHistory(pool, { ...options, dryRun, authorize }, now);
  it('previews without mutation, then removes expired original payloads while retaining message-ID uniqueness', async () => {
    const f = await fixture();
    expect((await sweep(true)).expiredTurns).toBeGreaterThanOrEqual(8);
    expect(await history.find(f.thread, f.session, 'ttl-1')).toEqual(f.turns[0]);
    expect((await sweep()).expiredTurns).toBeGreaterThanOrEqual(8);
    await expect(history.find(f.thread, f.session, 'ttl-1')).rejects.toMatchObject({ status: 410 });
    const rows = (await pool.query('SELECT value FROM trip_chat.conversation_turns WHERE thread_id=$1 AND sequence=1', [f.thread])).rows;
    expect(JSON.stringify(rows)).not.toContain('question 1'); expect(JSON.stringify(rows)).not.toContain('reply 1');
    expect((await history.page(f.thread, f.session)).turns).toEqual(f.turns.slice(8));
    expect((await history.header(f.thread, f.session))?.title).toBe('历史会话（旧消息已清理）');
    await expect(pool.query('INSERT INTO trip_chat.conversation_turns(thread_id,session_id,sequence,message_id,value) VALUES($1,$2,29,$3,$4)', [f.thread, f.session, 'ttl-1', f.turns[0]])).rejects.toMatchObject({ code: '23505' });
  });
  it('keeps exact 90-day boundaries and fresh turns even in an old session', async () => {
    const f = await fixture(3, 1);
    await pool.query('UPDATE trip_chat.conversation_turns SET recorded_at=$2 WHERE thread_id=$1 AND sequence=2', [f.thread, new Date(now.getTime() - 90 * 86400000)]);
    await pool.query("UPDATE trip_chat.conversation_sessions SET updated_at='2000-01-01' WHERE thread_id=$1", [f.thread]);
    await sweep();
    expect((await history.page(f.thread, f.session)).turns).toEqual(f.turns.slice(1));
  });
  it('paginates sparse retained sequences without empty-page loops or renumbering', async () => {
    const f = await fixture(40, 0);
    await pool.query('UPDATE trip_chat.conversation_turns SET recorded_at=$2 WHERE thread_id=$1 AND sequence%2=0', [f.thread, new Date(now.getTime() - 91 * 86400000)]);
    await sweep();
    const page = await history.page(f.thread, f.session);
    expect(page.turns).toEqual(f.turns.filter((_, n) => n % 2 === 0)); expect(page.hasMore).toBe(false);
  });
  it('bounds each thread to 100 payloads per pass and resumes safely', async () => {
    const f = await fixture(120, 120);
    expect((await sweep()).expiredTurns).toBeGreaterThanOrEqual(100);
    expect((await pool.query("SELECT count(*) AS n FROM trip_chat.conversation_turns WHERE thread_id=$1 AND value->>'kind'='expired-trip-history-v1'", [f.thread])).rows[0].n).toBe('100');
    await sweep(); expect((await history.page(f.thread, f.session)).turns).toEqual([]);
  });
  it('skips a held account lock and honors cancellation and revoked authorization', async () => {
    const f = await fixture(); const client = await pool.connect();
    try { await client.query('BEGIN'); await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [f.thread]); await sweep();
      expect(await history.find(f.thread, f.session, 'ttl-1')).toEqual(f.turns[0]);
    } finally { await client.query('ROLLBACK'); client.release(); }
    await expect(sweep(false, async () => { throw new Error('revoked'); })).rejects.toThrow('revoked');
    const controller = new AbortController(); controller.abort();
    await expect(expireHistory(pool, options, now, controller.signal)).rejects.toThrow();
    expect(await history.find(f.thread, f.session, 'ttl-1')).toEqual(f.turns[0]);
  });
  it('conservatively backfills legacy timestamps once rather than extending them with every new message', async () => {
    const f = await fixture();
    await pool.query('UPDATE trip_chat.conversation_turns SET recorded_at=NULL WHERE thread_id=$1', [f.thread]);
    await pool.query('UPDATE trip_chat.conversation_sessions SET updated_at=$2 WHERE thread_id=$1', [f.thread, new Date(now.getTime() - 30 * 86400000)]);
    await sweep();
    const timestamp = (await pool.query('SELECT recorded_at FROM trip_chat.conversation_turns WHERE thread_id=$1 LIMIT 1', [f.thread])).rows[0].recorded_at;
    await pool.query('UPDATE trip_chat.conversation_sessions SET updated_at=$2 WHERE thread_id=$1', [f.thread, now]); await sweep();
    expect((await pool.query('SELECT recorded_at FROM trip_chat.conversation_turns WHERE thread_id=$1 LIMIT 1', [f.thread])).rows[0].recorded_at).toEqual(timestamp);
    expect((await history.page(f.thread, f.session)).turns).toHaveLength(20);
  });
  it('keeps incomplete personal-memory updates safe instead of discarding their checkpoint', async () => {
    const account = `ttl-pending-${randomUUID()}`;
    const thread = createHash('sha256').update(`suixinfei-trip-conversation-v1:${account}`).digest('hex'); threads.push(thread);
    const service = new TripConversationService(stepAgent(async () => ({ text: 'fixture reply' })) as unknown as TripAgentService);
    const previous = process.env.TRIP_CHAT_DATABASE_URL; process.env.TRIP_CHAT_DATABASE_URL = database;
    let session: string | undefined;
    try {
      await service.send(account, { id: 'pending-1', text: 'fixture pending memory' }, async () => {});
      session = (await history.current(thread))!;
      const context = await Reflect.get(service, 'store');
      await context.graph.updateState({ configurable: { thread_id: sessionThread(thread, session) } }, { pendingMemory: { remember: [] } }, 'finalize');
      await pool.query('UPDATE trip_chat.conversation_turns SET recorded_at=$2 WHERE thread_id=$1', [thread, new Date(now.getTime() - 91 * 86400000)]);
      expect((await sweep()).pendingThreads).toBeGreaterThanOrEqual(1);
      expect(await history.find(thread, session, 'pending-1')).toBeDefined();
    } finally {
      await service.onModuleDestroy();
      for (const table of ['checkpoint_writes','checkpoint_blobs','checkpoints']) {
        await pool.query(`DELETE FROM trip_chat.${table} WHERE thread_id=$1`, [thread]);
        if (session) await pool.query(`DELETE FROM trip_chat.${table} WHERE thread_id=$1`, [sessionThread(thread, session)]);
      }
      if (previous === undefined) delete process.env.TRIP_CHAT_DATABASE_URL; else process.env.TRIP_CHAT_DATABASE_URL = previous;
    }
  });
  it('does not discard a completed checkpoint response missing from business history', async () => {
    const account = `ttl-unarchived-${randomUUID()}`;
    const thread = createHash('sha256').update(`suixinfei-trip-conversation-v1:${account}`).digest('hex'); threads.push(thread);
    const service = new TripConversationService(stepAgent(async () => ({ text: 'completed reply' })) as unknown as TripAgentService);
    const previous = process.env.TRIP_CHAT_DATABASE_URL; process.env.TRIP_CHAT_DATABASE_URL = database;
    let session: string | undefined;
    try {
      await service.send(account, { id: 'archived-1', text: 'old message' }, async () => {});
      await service.send(account, { id: 'unarchived-2', text: 'completed message' }, async () => {});
      session = (await history.current(thread))!;
      await pool.query('DELETE FROM trip_chat.conversation_turns WHERE thread_id=$1 AND message_id=$2', [thread, 'unarchived-2']);
      await pool.query('UPDATE trip_chat.conversation_turns SET recorded_at=$2 WHERE thread_id=$1', [thread, new Date(now.getTime() - 91 * 86400000)]);
      expect((await sweep()).pendingThreads).toBeGreaterThanOrEqual(1);
      expect(await history.find(thread, session, 'archived-1')).toBeDefined();
      expect((await pool.query('SELECT count(*) AS n FROM trip_chat.checkpoints WHERE thread_id=$1', [sessionThread(thread, session)])).rows[0].n).not.toBe('0');
    } finally {
      await service.onModuleDestroy();
      for (const table of ['checkpoint_writes','checkpoint_blobs','checkpoints']) {
        await pool.query(`DELETE FROM trip_chat.${table} WHERE thread_id=$1`, [thread]);
        if (session) await pool.query(`DELETE FROM trip_chat.${table} WHERE thread_id=$1`, [sessionThread(thread, session)]);
      }
      if (previous === undefined) delete process.env.TRIP_CHAT_DATABASE_URL; else process.env.TRIP_CHAT_DATABASE_URL = previous;
    }
  });
  it('discovers and expires bounded legacy-only history without requiring an account visit', async () => {
    const thread = `history-ttl-${randomUUID()}`, session = randomUUID(); threads.push(thread);
    const { PostgresStore } = await import('@langchain/langgraph-checkpoint-postgres/store');
    const store = new PostgresStore({ connectionOptions: { connectionString: database, max: 1 }, schema: 'trip_chat', ensureTables: false });
    store['core'].pool.on('error', () => {}); await store.setup();
    try {
      await store.put(['tripconversations', thread], session, { title: 'legacy original', first: 1, historyCount: 2, traceTurn: 2 });
      const fresh = { message: { id: 'legacy-2', text: 'fresh legacy' }, reply: { text: 'fresh reply' } };
      await store.put(['tripturns', thread, session], '2', fresh);
      await store.put(['tripturns', thread, session], '1', { message: { id: 'legacy-1', text: 'legacy original' }, reply: { text: 'legacy reply' } });
      await pool.query("UPDATE trip_chat.store SET created_at=$2 WHERE namespace_path=$1 AND key='1'", [`tripturns:${thread}:${session}`, new Date(now.getTime() - 91 * 86400000)]);
      expect((await sweep(true)).expiredTurns).toBeGreaterThanOrEqual(1);
      expect((await pool.query('SELECT count(*) AS n FROM trip_chat.conversation_turns WHERE thread_id=$1', [thread])).rows[0].n).toBe('0');
      await sweep();
      expect((await store.get(['tripturns', thread, session], '1'))?.value.kind).toBe('expired-trip-history-v1');
      await expect(history.find(thread, session, 'legacy-1')).rejects.toMatchObject({ status: 410 });
      await history.migrate(thread);
      await expect(history.find(thread, session, 'legacy-1')).rejects.toMatchObject({ status: 410 });
      expect((await history.page(thread, session)).turns).toEqual([fresh]);
    } finally {
      await pool.query('DELETE FROM trip_chat.store WHERE namespace_path=$1 OR starts_with(namespace_path,$2)', [`tripconversations:${thread}`, `tripturns:${thread}:`]);
      await store.stop();
    }
  });
  it('clears only proven-equivalent legacy copies and expired stream payloads, keeping tombstones and plans', async () => {
    const f = await fixture();
    const { PostgresStore } = await import('@langchain/langgraph-checkpoint-postgres/store');
    const store = new PostgresStore({ connectionOptions: { connectionString: database, max: 1 }, schema: 'trip_chat', ensureTables: false });
    store['core'].pool.on('error', () => {}); await store.setup();
    try {
      await store.put(['tripturns', f.thread, f.session], '1', f.turns[0]);
      await store.put(['tripturns', f.thread, f.session], '2', { ...f.turns[1], otherVersion: true });
      await pool.query(`INSERT INTO trip_chat.conversation_plans(thread_id,session_id,plan_id,value) VALUES($1,$2,'saved-plan','{"revision":1,"title":"keep plan"}')`, [f.thread, f.session]);
      const journal = new TripStreamJournal(pool, () => now.getTime() - 92 * 86400000);
      await journal.setup(); const key = { account: f.thread, session: f.session, request: 'ttl-1' }; const owner = await journal.begin(key);
      await journal.append(key, owner!, { type: 'result', reply: f.turns[0].reply, sessionId: f.session });
      const report = await sweep(); expect(report.legacyCopies).toBeGreaterThanOrEqual(1); expect(report.streamPayloads).toBeGreaterThanOrEqual(1);
      expect((await store.get(['tripturns', f.thread, f.session], '1'))?.value.kind).toBe('expired-trip-history-v1');
      expect((await store.get(['tripturns', f.thread, f.session], '1'))?.value.message?.id).toBe('ttl-1');
      expect((await store.get(['tripturns', f.thread, f.session], '2'))?.value.otherVersion).toBe(true);
      expect((await pool.query('SELECT events FROM trip_chat.stream_requests WHERE account=$1', [f.thread])).rows[0].events).toEqual([]);
      expect(await journal.begin(key)).toBeNull(); expect((await history.plans(f.thread, f.session)).plans[0].title).toBe('keep plan');
    } finally { await store.stop(); await pool.query('DELETE FROM trip_chat.store WHERE starts_with(namespace_path,$1)', [`tripturns:${f.thread}:`]); await pool.query('DELETE FROM trip_chat.stream_requests WHERE account=$1', [f.thread]); }
  });
  it('continues summarizing with sparse retained message sequences instead of guessing anchors from counts', async () => {
    const account = `ttl-sparse-${randomUUID()}`;
    const thread = createHash('sha256').update(`suixinfei-trip-conversation-v1:${account}`).digest('hex'); threads.push(thread);
    let calls = 0; const reserve = jest.fn();
    const service = new TripConversationService(stepAgent(async () => { calls++; return { text: 'fixture reply' }; }, async () => 'fixture summary') as unknown as TripAgentService);
    const previous = process.env.TRIP_CHAT_DATABASE_URL; process.env.TRIP_CHAT_DATABASE_URL = database;
    try {
      for (let n = 1; n <= 8; n++) await service.send(account, { id: `gap-${n}`, text: `fixture ${n}` }, reserve);
      await pool.query('UPDATE trip_chat.conversation_turns SET recorded_at=$2 WHERE thread_id=$1', [thread, now]);
      await pool.query('UPDATE trip_chat.conversation_turns SET recorded_at=$2 WHERE thread_id=$1 AND sequence%2=0', [thread, new Date(now.getTime() - 91 * 86400000)]);
      await sweep(); expect((await service.read(account)).turns).toHaveLength(4);
      for (let n = 9; n <= 12; n++) await service.send(account, { id: `gap-${n}`, text: `fixture ${n}` }, reserve);
      expect((await service.read(account)).turns).toHaveLength(8); expect(calls).toBe(12); expect(reserve).toHaveBeenCalledTimes(12);
    } finally {
      await service.reset(account, true).catch(() => {}); await service.onModuleDestroy();
      if (previous === undefined) delete process.env.TRIP_CHAT_DATABASE_URL; else process.env.TRIP_CHAT_DATABASE_URL = previous;
    }
  });
  it('clears dependent checkpoint/summary state and repairs from remaining history without another model call', async () => {
    const account = `ttl-agent-${randomUUID()}`;
    const thread = createHash('sha256').update(`suixinfei-trip-conversation-v1:${account}`).digest('hex'); threads.push(thread);
    let calls = 0; const reserve = jest.fn();
    const service = new TripConversationService(stepAgent(async () => { calls++; return { text: 'fixture reply' }; }, async () => 'fixture summary') as unknown as TripAgentService);
    const previous = process.env.TRIP_CHAT_DATABASE_URL; process.env.TRIP_CHAT_DATABASE_URL = database;
    try {
      for (let n = 1; n <= 8; n++) await service.send(account, { id: `old-${n}`, text: `fixture ${n}` }, reserve);
      await pool.query('UPDATE trip_chat.conversation_turns SET recorded_at=$2 WHERE thread_id=$1', [thread, now]);
      await pool.query('UPDATE trip_chat.conversation_turns SET recorded_at=$2 WHERE thread_id=$1 AND sequence<=3', [thread, new Date(now.getTime() - 91 * 86400000)]);
      await sweep();
      expect((await service.read(account)).turns).toHaveLength(5);
      await expect(service.send(account, { id: 'old-1', text: 'fixture 1' }, reserve)).rejects.toMatchObject({ status: 410 });
      expect(calls).toBe(8); expect(reserve).toHaveBeenCalledTimes(8);
    } finally {
      await service.reset(account, true).catch(() => {}); await service.onModuleDestroy();
      if (previous === undefined) delete process.env.TRIP_CHAT_DATABASE_URL; else process.env.TRIP_CHAT_DATABASE_URL = previous;
    }
  });
});
