import { createHash, randomUUID } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { TripAgentService } from '../route/trip-agent.service';
import { stepAgent } from '../route/trip-agent.fixture';
import { TripConversationService } from '../route/trip-conversation.service';
import { TripAiLedger } from '../route/trip-ai-ledger';
import { FlightMcpQuota } from '../route/flight-mcp-quota';
import { pruneCheckpoints } from './checkpoint-pruning';

const database = process.env.TEST_TRIP_AI_DATABASE_URL;
if (database) {
  let valid = false;
  try {
    const url = new URL(database);
    valid = ['postgres:', 'postgresql:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && url.pathname === '/flight_regression_test' && !url.search && !url.hash;
  } catch { /* Never include the URL in an error. */ }
  if (!valid) throw new Error('Disposable loopback test database required');
}
const now = new Date('2010-01-01T00:00:00.000Z');
const options = { dryRun: false, minAgeHours: 24, keepLatest: 2, maxThreads: 50, maxCheckpoints: 1000 };
const signal = () => new AbortController().signal;
const threadId = (id: string) => createHash('sha256').update(`suixinfei-trip-conversation-v1:${id}`).digest('hex');

describe('checkpoint pruning input boundaries', () => {
  const connect = jest.fn();
  const pool = { connect } as unknown as Pool;
  beforeEach(() => connect.mockClear());
  it.each([
    { minAgeHours: 0 }, { minAgeHours: NaN }, { minAgeHours: 87601 },
    { keepLatest: 1 }, { keepLatest: 101 }, { keepLatest: 2.5 },
    { maxThreads: 0 }, { maxThreads: 51 }, { maxCheckpoints: 0 }, { maxCheckpoints: 1001 },
    { dryRun: 'false' }, { authorize: false },
  ])('rejects invalid bounded options before acquiring a connection: %j', async value => {
    await expect(pruneCheckpoints(pool, { ...options, ...value } as typeof options, now, signal())).rejects.toThrow('Invalid checkpoint pruning options');
    expect(connect).not.toHaveBeenCalled();
  });
  it('rejects an invalid date and pre-aborted signal without opening a connection', async () => {
    await expect(pruneCheckpoints(pool, options, new Date(NaN), signal())).rejects.toThrow('Invalid checkpoint pruning options');
    const controller = new AbortController();
    controller.abort(new Error('sensitive abort reason'));
    await expect(pruneCheckpoints(pool, options, now, controller.signal)).rejects.toThrow('Checkpoint pruning cancelled');
    expect(connect).not.toHaveBeenCalled();
  });
  it('releases a late connection after cancellation while waiting for the pool', async () => {
    let resolve!: (value: PoolClient) => void;
    connect.mockImplementationOnce(() => new Promise<PoolClient>(done => { resolve = done; }));
    const controller = new AbortController();
    const pending = pruneCheckpoints(pool, options, now, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow('Checkpoint pruning cancelled');
    const release = jest.fn();
    resolve({ release } as unknown as PoolClient);
    await Promise.resolve();
    expect(release).toHaveBeenCalledWith(true);
    expect(release).toHaveBeenCalledTimes(1);
  });
  it('skips missing checkpoint tables without issuing any delete', async () => {
    const query = jest.fn(async (sql: string) => ({ rows: sql.includes('pg_try_advisory') ? [{ locked: true }] : [{}] }));
    const release = jest.fn();
    connect.mockResolvedValueOnce({ query, release });
    await expect(pruneCheckpoints(pool, options, now, signal())).resolves.toEqual({ skipped: true, threads: 0, checkpoints: 0, blobs: 0, writes: 0, diagnostics: { passSkipReason: 'missing-tables' } });
    expect(query.mock.calls.some(([sql]) => sql.includes('DELETE'))).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
  });
  it('materializes bounded reference metadata once rather than rescanning it for every auxiliary row', async () => {
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('pg_try_advisory')) return { rows: [{ locked: true }] };
      if (sql.includes('to_regclass')) return { rows: [{ checkpoints: 'present', blobs: 'present', writes: 'present' }] };
      if (sql.includes('WITH ranked')) return { rows: [{ thread_id: 'bounded' }] };
      if (sql.includes('SELECT checkpoint_ns, checkpoint_id')) return { rows: ['3', '2', '1'].map(checkpoint_id => ({
        checkpoint_ns: '', checkpoint_id, parent_checkpoint_id: null,
        checkpoint: { ts: '2000-01-01T00:00:00.000Z', channel_versions: { state: '1' } },
        metadata: { source: 'loop', step: 1, parents: {} },
      })) };
      return { rows: [], rowCount: 1 };
    });
    connect.mockResolvedValueOnce({ query, release: jest.fn() });
    await pruneCheckpoints(pool, options, now, signal());
    const statements = query.mock.calls.map(([sql]) => sql).filter(sql => sql.includes('WITH doomed'));
    expect(statements).toHaveLength(3);
    for (const sql of statements) {
      expect(sql).toContain('doomed AS MATERIALIZED');
      expect(sql).toContain('retained AS MATERIALIZED');
    }
  });
  const validRow = (checkpoint_id = '1') => ({
    checkpoint_ns: '', checkpoint_id, parent_checkpoint_id: null,
    checkpoint: { ts: '2000-01-01T00:00:00.000Z', channel_versions: { state: '1' } },
    metadata: { source: 'loop', step: 1, parents: {} },
  });
  const fixture = (threads: Record<string, unknown[]>, busy = new Set<string>(), globalBusy = false) => {
    const query = jest.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes('pg_try_advisory')) return { rows: [{ locked: values.length ? !busy.has(String(values[0])) : !globalBusy }] };
      if (sql.includes('to_regclass')) return { rows: [{ checkpoints: 'present', blobs: 'present', writes: 'present' }] };
      if (sql.includes('WITH ranked')) return { rows: Object.keys(threads).map(thread_id => ({ thread_id })) };
      if (sql.includes('SELECT checkpoint_ns, checkpoint_id')) return { rows: threads[String(values[0])] };
      return { rows: [{ count: '1' }], rowCount: 1 };
    });
    connect.mockResolvedValueOnce({ query, release: jest.fn() });
    return query;
  };
  it('counts actual bounded candidates, inspections and distinct skip reasons without record values', async () => {
    const query = fixture({
      'private-busy': [],
      'private-malformed': [{ ...validRow(), checkpoint: { ts: 'invalid-private-value' } }],
      'private-subgraph': [{ ...validRow(), metadata: { source: 'loop', step: 1, parents: { private: 'parent' } } }],
      'private-delta': [{ ...validRow(), metadata: { source: 'loop', step: 1, parents: {}, counters_since_delta_snapshot: {} } }],
      'private-oversized': Array.from({ length: 10001 }, () => validRow()),
      'private-no-eligible': [validRow()],
      'private-eligible': ['3', '2', '1'].map(validRow),
    }, new Set(['private-busy']));
    const result = await pruneCheckpoints(pool, options, now, signal());
    expect(result).toMatchObject({ threads: 1, checkpoints: 1, diagnostics: {
      candidateThreads: 7, inspectedThreads: 6, inspectedCheckpoints: 10008,
      busyThreads: 1, malformedThreads: 1, unsupportedThreads: 2, oversizedThreads: 1,
      noEligibleThreads: 1, deferredThreads: 0,
    } });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(query.mock.calls.filter(([sql]) => sql.includes('WITH ranked'))).toHaveLength(1);
    expect(query.mock.calls.filter(([sql]) => sql.includes('SELECT checkpoint_ns, checkpoint_id'))).toHaveLength(6);
    expect(query.mock.calls.filter(([sql]) => sql.includes('DELETE'))).toHaveLength(3);
  });
  it.each([false, true])('reports candidates not inspected after the existing checkpoint cap (dryRun=%s)', async dryRun => {
    const query = fixture({ first: ['3', '2', '1'].map(validRow), deferred: [validRow()] });
    const result = await pruneCheckpoints(pool, { ...options, dryRun, maxCheckpoints: 1 }, now, signal());
    expect(result).toMatchObject({ checkpoints: 1, diagnostics: {
      candidateThreads: 2, inspectedThreads: 1, inspectedCheckpoints: 3, deferredThreads: 1,
      busyThreads: 0, malformedThreads: 0, unsupportedThreads: 0, oversizedThreads: 0, noEligibleThreads: 0,
    } });
    expect(query.mock.calls.filter(([sql]) => sql.includes('SELECT checkpoint_ns, checkpoint_id'))).toHaveLength(1);
  });
  it('distinguishes an empty candidate set from a globally busy pass without inventing inspections', async () => {
    fixture({});
    await expect(pruneCheckpoints(pool, options, now, signal())).resolves.toMatchObject({ diagnostics: {
      candidateThreads: 0, inspectedThreads: 0, inspectedCheckpoints: 0, busyThreads: 0,
      malformedThreads: 0, unsupportedThreads: 0, oversizedThreads: 0, noEligibleThreads: 0, deferredThreads: 0,
    } });
    const query = fixture({}, new Set(), true);
    await expect(pruneCheckpoints(pool, options, now, signal())).resolves.toMatchObject({ skipped: true, diagnostics: { passSkipReason: 'busy' } });
    expect(query.mock.calls.some(([sql]) => sql.includes('WITH ranked'))).toBe(false);
  });
  it('sanitizes connection failures', async () => {
    connect.mockRejectedValueOnce(new Error('postgres://secret records'));
    await expect(pruneCheckpoints(pool, options, now, signal())).rejects.toThrow('Checkpoint pruning failed');
  });
});

(database ? describe : describe.skip)('checkpoint pruning with real PostgreSQL and PostgresSaver', () => {
  const pool = new Pool({ connectionString: database, max: 4, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
  const chat = jest.fn().mockResolvedValue({ text: '可用班表', criteria: { origin: '上海', card: '666' } });
  const service = new TripConversationService(stepAgent(chat) as unknown as TripAgentService);
  const services: TripConversationService[] = [];
  const accounts: string[] = [];
  const priorChat = process.env.TRIP_CHAT_DATABASE_URL;
  const priorQuota = process.env.FLIGHT_MCP_QUOTA_DATABASE_URL;
  const quota = new FlightMcpQuota();
  const ledger = new TripAiLedger();
  const user = randomUUID();
  const attempts = [randomUUID(), randomUUID(), randomUUID()];
  const fixtureDay = new Date(Date.UTC(1700, 0, 1) + Math.floor(Math.random() * 100_000) * 86400_000).toISOString().slice(0, 10);
  const saver = new PostgresSaver(pool, undefined, { schema: 'trip_chat' });
  const account = () => { const id = randomUUID(); accounts.push(id); return id; };
  const sessionThreads = new Map<string, string>();
  const checkpointThread = (id: string) => sessionThreads.get(id)!;
  const run = (override = {}) => pruneCheckpoints(pool, { ...options, ...override }, now, signal());
  const snapshot = async (id: string) => {
    const result: Record<string, unknown[]> = {};
    for (const table of ['checkpoints', 'checkpoint_blobs', 'checkpoint_writes']) {
      result[table] = (await pool.query(`SELECT row_to_json(t) AS data FROM trip_chat.${table} t WHERE thread_id = $1 ORDER BY row_to_json(t)::text`, [checkpointThread(id)])).rows;
    }
    return result;
  };
  const age = (id: string) => pool.query(`UPDATE trip_chat.checkpoints SET checkpoint = jsonb_set(checkpoint, '{ts}', '"2000-01-01T00:00:00.000Z"') WHERE thread_id = $1`, [checkpointThread(id)]);
  const seed = async () => {
    const id = account();
    const first = await service.send(id, { id: 'first', text: '查去程' }, async () => {});
    const latest = await service.send(id, { id: 'second', text: '查返程' }, async () => {});
    const accountKey = threadId(id);
    const sessionId = (await pool.query('SELECT session_id FROM trip_chat.conversation_active WHERE thread_id = $1', [accountKey])).rows[0]?.session_id;
    if (!sessionId) throw new Error(`no active session for pruning fixture account ${id}`);
    sessionThreads.set(id, createHash('sha256').update(`suixinfei-trip-conversation-session-v1:${accountKey}:${sessionId}`).digest('hex'));
    await age(id);
    return { id, first, latest };
  };
  const business = async () => {
    const result: Record<string, unknown[]> = {};
    const tables = (await pool.query(`SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('public', 'trip_chat') AND tablename NOT IN ('checkpoints', 'checkpoint_blobs', 'checkpoint_writes') ORDER BY schemaname, tablename`)).rows;
    for (const { schemaname, tablename } of tables) {
      // Names originate from the disposable fixture's catalog, not request input.
      const quote = (name: string) => '"' + name.replace(/"/g, '""') + '"';
      result[`${schemaname}.${tablename}`] = (await pool.query(`SELECT row_to_json(t) AS data FROM ${quote(schemaname)}.${quote(tablename)} t ORDER BY row_to_json(t)::text`)).rows;
    }
    return result;
  };
  beforeAll(async () => {
    process.env.TRIP_CHAT_DATABASE_URL = database!;
    process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = database!;
    await service.read(account());
    await quota.readTripSettings();
    await ledger.summary(database!);
    await pool.query('INSERT INTO flight_mcp_users (id, name) VALUES ($1, $2)', [user, 'pruning-fixture']);
    await pool.query('INSERT INTO flight_site_daily_chat (user_id, day, calls) VALUES ($1, $2, 1)', [user, fixtureDay]);
    await pool.query('INSERT INTO trip_ai_days (day, accounted_nano_cny) VALUES ($1, 300)', [fixtureDay]);
    for (const [index, state] of ['pending', 'unknown', 'settled'].entries()) {
      await pool.query(`INSERT INTO trip_ai_attempts (id, budget_day, started_at, channel, model, tariff_version, state, reserved_nano_cny)
        VALUES ($1, $2, '2000-01-01', 'chat', 'fixture', 'fixture', $3, 100)`, [attempts[index], fixtureDay, state]);
    }
  });
  afterEach(async () => {
    for (const table of ['checkpoint_blobs', 'checkpoint_writes', 'checkpoints']) {
      await pool.query(`DELETE FROM trip_chat.${table} WHERE thread_id = ANY($1::text[])`, [accounts.map(checkpointThread)]);
    }
    await pool.query(`DELETE FROM trip_chat.stream_requests WHERE account = ANY($1::text[])`, [accounts.map(threadId)]);
    await pool.query(`DELETE FROM trip_chat.store WHERE namespace_path = ANY($1::text[])`, [accounts.map(id => `tripusers:${threadId(id)}`)]);
    accounts.length = 0;
    chat.mockClear();
  });
  afterAll(async () => {
    await pool.query('DELETE FROM trip_ai_attempts WHERE id = ANY($1::uuid[])', [attempts]);
    await pool.query('DELETE FROM trip_ai_days WHERE day = $1', [fixtureDay]);
    await pool.query('DELETE FROM flight_site_daily_chat WHERE user_id = $1', [user]);
    await pool.query('DELETE FROM flight_mcp_users WHERE id = $1', [user]);
    await Promise.all([service.onModuleDestroy(), quota.onModuleDestroy(), ledger.onModuleDestroy(), ...services.map(next => next.onModuleDestroy()), pool.end()]);
    if (priorQuota === undefined) delete process.env.FLIGHT_MCP_QUOTA_DATABASE_URL;
    else process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = priorQuota;
    if (priorChat === undefined) delete process.env.TRIP_CHAT_DATABASE_URL;
    else process.env.TRIP_CHAT_DATABASE_URL = priorChat;
  });

  it('previews without writes, keeps latest two even when all expired, restores genuine checkpoints and deduplicates without reserve/model repeat', async () => {
    const { id, first, latest } = await seed();
    await pool.query(`INSERT INTO trip_chat.store (namespace_path, key, value) VALUES ($1, 'preferences', '{"origin":"上海"}')`, [`tripusers:${threadId(id)}`]);
    await pool.query(`INSERT INTO trip_chat.stream_requests (account, session, request, owner, terminal, expires)
      VALUES ($1, 'expired-session', 'expired-request', 'fixture', true, 0)`, [threadId(id)]);
    const before = await snapshot(id);
    const saved = await saver.getTuple({ configurable: { thread_id: checkpointThread(id) } });
    const protectedBusiness = await business();
    const preview = await run({ dryRun: true });
    expect(preview).toMatchObject({ skipped: false, threads: 1, checkpoints: before.checkpoints.length - 2 });
    expect(await snapshot(id)).toEqual(before);
    expect(await run()).toEqual(preview);
    expect((await snapshot(id)).checkpoints).toHaveLength(2);
    expect(await saver.getTuple({ configurable: { thread_id: checkpointThread(id) } })).toEqual(saved);
    expect(await business()).toEqual(protectedBusiness);
    const restored = new TripConversationService(stepAgent(chat) as unknown as TripAgentService);
    services.push(restored);
    await expect(restored.read(id)).resolves.toEqual({ turns: [first, latest] });
    const reserve = jest.fn();
    chat.mockClear();
    await expect(restored.send(id, latest.message, reserve)).resolves.toEqual(latest);
    expect(reserve).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
    await expect(run()).resolves.toMatchObject({ threads: 0, checkpoints: 0, blobs: 0, writes: 0 });
  });

  it('skips busy account threads and overlapping global passes', async () => {
    const { id } = await seed();
    const before = await snapshot(id);
    const owner = await pool.connect();
    try {
      await owner.query('BEGIN');
      await owner.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [checkpointThread(id)]);
      await expect(run()).resolves.toMatchObject({ skipped: false, threads: 0, checkpoints: 0, diagnostics: { candidateThreads: 1, inspectedThreads: 0, inspectedCheckpoints: 0, busyThreads: 1 } });
      expect(await snapshot(id)).toEqual(before);
      await owner.query('SELECT pg_advisory_xact_lock(1050901, 40)');
      await expect(run()).resolves.toEqual({ skipped: true, threads: 0, checkpoints: 0, blobs: 0, writes: 0, diagnostics: { passSkipReason: 'busy' } });
    } finally { await owner.query('ROLLBACK'); owner.release(); }
  });

  it('keeps latest two per namespace and blob versions referenced by any retained checkpoint', async () => {
    const { id } = await seed();
    await pool.query(`INSERT INTO trip_chat.checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, checkpoint, metadata)
      SELECT thread_id, 'nested', checkpoint_id, parent_checkpoint_id, checkpoint, metadata FROM trip_chat.checkpoints WHERE thread_id = $1`, [checkpointThread(id)]);
    const oldest = (await pool.query(`SELECT checkpoint_id FROM trip_chat.checkpoints WHERE thread_id = $1 AND checkpoint_ns = '' ORDER BY checkpoint_id LIMIT 1`, [checkpointThread(id)])).rows[0].checkpoint_id;
    await pool.query(`UPDATE trip_chat.checkpoints SET checkpoint = jsonb_set(checkpoint, '{channel_versions,shared}', '"shared-version"') WHERE thread_id = $1`, [checkpointThread(id)]);
    await pool.query(`INSERT INTO trip_chat.checkpoint_blobs (thread_id, checkpoint_ns, channel, version, type, blob) VALUES ($1, '', 'shared', 'shared-version', 'json', $2), ($1, 'nested', 'shared', 'orphan', 'json', $2)`, [checkpointThread(id), Buffer.from('null')]);
    await pool.query(`INSERT INTO trip_chat.checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, blob) VALUES ($1, '', $2, 'fixture-parent', 99, '__pregel_tasks', 'json', $3)`, [checkpointThread(id), oldest, Buffer.from('null')]);
    await pool.query(`UPDATE trip_chat.checkpoints SET parent_checkpoint_id = $2 WHERE thread_id = $1 AND checkpoint_ns = 'nested'`, [checkpointThread(id), oldest]);
    await run();
    expect((await pool.query(`SELECT checkpoint_ns, count(*) FROM trip_chat.checkpoints WHERE thread_id = $1 GROUP BY checkpoint_ns ORDER BY checkpoint_ns`, [checkpointThread(id)])).rows).toEqual([{ checkpoint_ns: '', count: '2' }, { checkpoint_ns: 'nested', count: '2' }]);
    expect((await pool.query(`SELECT version FROM trip_chat.checkpoint_blobs WHERE thread_id = $1 AND channel = 'shared'`, [checkpointThread(id)])).rows).toEqual([{ version: 'shared-version' }]);
    expect((await pool.query(`SELECT task_id FROM trip_chat.checkpoint_writes WHERE thread_id = $1 AND task_id = 'fixture-parent'`, [checkpointThread(id)])).rowCount).toBe(1);
  });

  it.each([
    `checkpoint - 'channel_versions'`, `jsonb_set(checkpoint, '{channel_versions}', 'null')`,
    `jsonb_set(checkpoint, '{channel_versions}', '{"bad":null}')`,
    `checkpoint - 'ts'`, `jsonb_set(checkpoint, '{ts}', '"2000-02-31T00:00:00.000Z"')`,
  ])('fails closed for missing or corrupt checkpoint metadata: %s', async expression => {
    const { id } = await seed();
    await pool.query(`UPDATE trip_chat.checkpoints SET checkpoint = ${expression} WHERE thread_id = $1 AND checkpoint_id = (SELECT max(checkpoint_id) FROM trip_chat.checkpoints WHERE thread_id = $1)`, [checkpointThread(id)]);
    const before = await snapshot(id);
    await expect(run()).resolves.toMatchObject({ checkpoints: 0, blobs: 0, writes: 0, diagnostics: { candidateThreads: 1, inspectedThreads: 1, malformedThreads: 1 } });
    expect(await snapshot(id)).toEqual(before);
  });

  it.each(['null', '{}', '{"source":"bad","step":1,"parents":{}}',
    '{"source":"loop","step":null,"parents":{}}', '{"source":"loop","step":1,"parents":null}',
    '{"source":"loop","step":1,"parents":{"nested":"valid-parent-checkpoint"}}',
    '{"source":"loop","step":1,"parents":{"nested":null}}',
    '{"source":"loop","step":1,"parents":{},"counters_since_delta_snapshot":{"delta":[1,1]}}'])
  ('fails closed for corrupt saver metadata or unsupported delta ancestors: %s', async metadata => {
    const { id } = await seed();
    await pool.query(`UPDATE trip_chat.checkpoints SET metadata = $2::jsonb WHERE thread_id = $1`, [checkpointThread(id), metadata]);
    const before = await snapshot(id);
    await expect(run()).resolves.toMatchObject({ checkpoints: 0 });
    expect(await snapshot(id)).toEqual(before);
  });

  it('enforces a whole-pass checkpoint bound, thread bound and age threshold', async () => {
    await seed(); await seed(); await seed();
    await expect(run({ maxThreads: 1, maxCheckpoints: 1 })).resolves.toMatchObject({ threads: 1, checkpoints: 1 });
    await expect(run({ maxCheckpoints: 2 })).resolves.toMatchObject({ checkpoints: 2 });
    for (const id of accounts) await pool.query(`UPDATE trip_chat.checkpoints SET checkpoint = jsonb_set(checkpoint, '{ts}', '"2009-12-31T12:00:00.000Z"') WHERE thread_id = $1`, [checkpointThread(id)]);
    await expect(run()).resolves.toMatchObject({ threads: 0, checkpoints: 0 });
  });

  it('caps real checkpoint deletion at 1000 and auxiliary deletion at 10000 rows for the whole pass', async () => {
    const { id } = await seed();
    const thread = checkpointThread(id);
    await pool.query(`INSERT INTO trip_chat.checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, checkpoint, metadata)
      SELECT c.thread_id, 'bounded', lpad(n::text, 5, '0'), NULL, c.checkpoint, c.metadata
      FROM (SELECT * FROM trip_chat.checkpoints WHERE thread_id = $1 LIMIT 1) c CROSS JOIN generate_series(1, 1002) n`, [thread]);
    await pool.query(`INSERT INTO trip_chat.checkpoint_blobs (thread_id, checkpoint_ns, channel, version, type, blob)
      SELECT $1, 'bounded', 'orphan', n::text, 'json', 'null'::bytea FROM generate_series(1, 10001) n`, [thread]);
    await pool.query(`INSERT INTO trip_chat.checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, blob)
      SELECT $1, 'bounded', 'not-a-checkpoint', 'orphan', n, 'orphan', 'json', 'null'::bytea FROM generate_series(1, 10001) n`, [thread]);
    const before = await snapshot(id);
    const preview = await run({ dryRun: true });
    expect(preview).toMatchObject({ threads: 1, checkpoints: 1000, blobs: 10000, writes: 10000 });
    expect(await snapshot(id)).toEqual(before);
    expect(await run()).toEqual(preview);
    expect((await snapshot(id)).checkpoints).toHaveLength(before.checkpoints.length - 1000);
  });

  it('fails closed on threads exceeding the bounded metadata inspection size', async () => {
    const { id } = await seed();
    await pool.query(`INSERT INTO trip_chat.checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, checkpoint, metadata)
      SELECT c.thread_id, 'oversized', lpad(n::text, 5, '0'), NULL, c.checkpoint, c.metadata
      FROM (SELECT * FROM trip_chat.checkpoints WHERE thread_id = $1 LIMIT 1) c CROSS JOIN generate_series(1, 10001) n`, [checkpointThread(id)]);
    await expect(run()).resolves.toMatchObject({ threads: 0, checkpoints: 0, blobs: 0, writes: 0, diagnostics: { candidateThreads: 1, inspectedThreads: 1, inspectedCheckpoints: 10001, oversizedThreads: 1 } });
    expect((await pool.query('SELECT count(*) FROM trip_chat.checkpoints WHERE thread_id = $1 AND checkpoint_ns = $2', [checkpointThread(id), 'oversized'])).rows[0].count).toBe('10001');
  });

  it('revalidates manual authorization under both locks and before every deletion, rolling back on revocation', async () => {
    const { id } = await seed();
    const before = await snapshot(id);
    const authorize = jest.fn().mockResolvedValue(undefined);
    await run({ dryRun: true, authorize });
    expect(authorize).toHaveBeenCalledTimes(2);
    authorize.mockClear();
    authorize.mockImplementation(async () => {
      if (authorize.mock.calls.length === 4) throw new Error('sensitive revoked identity');
    });
    await expect(run({ authorize })).rejects.toThrow('Checkpoint pruning failed');
    expect(authorize).toHaveBeenCalledTimes(4);
    expect(await snapshot(id)).toEqual(before);
    authorize.mockReset().mockResolvedValue(undefined);
    await run({ authorize });
    expect(authorize).toHaveBeenCalledTimes(5);
  });

  it('rolls back partial deletions, sanitizes database errors and releases locks', async () => {
    const { id } = await seed();
    const before = await snapshot(id);
    const name = `pruning_${randomUUID().replace(/-/g, '')}`;
    await pool.query(`CREATE FUNCTION trip_chat.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.thread_id = '${checkpointThread(id)}' THEN RAISE EXCEPTION 'sensitive fixture record'; END IF; RETURN OLD; END $$`);
    try {
      await pool.query(`CREATE TRIGGER ${name} BEFORE DELETE ON trip_chat.checkpoints FOR EACH ROW EXECUTE FUNCTION trip_chat.${name}()`);
      await expect(run()).rejects.toThrow('Checkpoint pruning failed');
      expect(await snapshot(id)).toEqual(before);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${name} ON trip_chat.checkpoints`);
      await pool.query(`DROP FUNCTION trip_chat.${name}()`);
    }
    await expect(run()).resolves.toMatchObject({ threads: 1 });
  });

  it('cancels an in-flight statement without committing partial deletion or retaining the connection', async () => {
    const { id } = await seed();
    const before = await snapshot(id);
    const name = `pruning_${randomUUID().replace(/-/g, '')}`;
    const controller = new AbortController();
    const noticed = () => controller.abort();
    const clients = new Set<PoolClient>();
    const acquire = (client: PoolClient) => { clients.add(client); client.once('notice', noticed); };
    await pool.query(`CREATE FUNCTION trip_chat.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.thread_id = '${checkpointThread(id)}' THEN RAISE NOTICE '${name}'; PERFORM pg_sleep(2); END IF; RETURN OLD; END $$`);
    try {
      await pool.query(`CREATE TRIGGER ${name} BEFORE DELETE ON trip_chat.checkpoints FOR EACH ROW EXECUTE FUNCTION trip_chat.${name}()`);
      pool.on('acquire', acquire);
      await expect(pruneCheckpoints(pool, options, now, controller.signal)).rejects.toThrow('Checkpoint pruning cancelled');
    } finally {
      pool.removeListener('acquire', acquire);
      for (const client of clients) client.removeListener('notice', noticed);
      await pool.query(`DROP TRIGGER IF EXISTS ${name} ON trip_chat.checkpoints`);
      await pool.query(`DROP FUNCTION trip_chat.${name}()`);
    }
    expect(await snapshot(id)).toEqual(before);
    await expect(run()).resolves.toMatchObject({ threads: 1 });
  }, 10000);
});
