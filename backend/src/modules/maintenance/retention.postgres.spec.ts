import { createHash, randomUUID } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { FlightMcpQuota } from '../route/flight-mcp-quota';
import { TripAgentService } from '../route/trip-agent.service';
import { stepAgent } from '../route/trip-agent.fixture';
import { TripAiLedger } from '../route/trip-ai-ledger';
import { TripConversationService } from '../route/trip-conversation.service';
import { readRetentionConfig } from './retention.config';
import { sweepPostgres } from './retention.postgres';

const database = process.env.TEST_TRIP_AI_DATABASE_URL;
if (database) {
  let valid = false;
  try {
    const url = new URL(database);
    valid = ['postgres:', 'postgresql:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && url.pathname === '/flight_regression_test' && !url.search && !url.hash;
  } catch { /* Reject malformed credentials without displaying them. */ }
  if (!valid) throw new Error('Disposable loopback test database required');
}
const now = new Date('2010-01-01T16:00:00.000Z');
const config = { ...readRetentionConfig({}), enabled: true, dryRun: false };
const threadId = (account: string) => createHash('sha256').update(`suixinfei-trip-conversation-v1:${account}`).digest('hex');
const signal = () => new AbortController().signal;
const chatRole = new Set<'chat'>(['chat']);
const usageTables = ['flight_mcp_daily_quota', 'flight_trip_regression_daily', 'flight_site_daily_email',
  'flight_site_daily_chat', 'flight_mcp_user_daily_usage'] as const;

(database ? describe : describe.skip)('PostgreSQL retention on the disposable regression database', () => {
  const pool = new Pool({ connectionString: database, max: 4, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
  const chat = jest.fn().mockResolvedValue({ text: '找到可用班表', criteria: { origin: '上海', card: '666' } });
  const service = new TripConversationService(stepAgent(chat) as unknown as TripAgentService);
  const quota = new FlightMcpQuota();
  const ledger = new TripAiLedger();
  const accounts: string[] = [];
  const extraServices: TripConversationService[] = [];
  const priorChat = process.env.TRIP_CHAT_DATABASE_URL;
  const priorQuota = process.env.FLIGHT_MCP_QUOTA_DATABASE_URL;
  const priorLimit = process.env.TRIP_AI_DAILY_LIMIT_CNY;
  const fixtureDay = `${1700 + Math.floor(Math.random() * 200)}-02-03`;
  const usageDays = [fixtureDay, '2009-10-03', '2009-10-04', '2010-01-02'];
  let user: string;

  const run = (dryRun = false, roles: ReadonlySet<'chat' | 'usage' | 'budget'> = chatRole) =>
    sweepPostgres(pool, roles, { ...config, dryRun }, now, signal());
  const account = () => { const value = randomUUID(); accounts.push(value); return value; };
  const sessionThread = async (id: string) => {
    const accountKey = threadId(id);
    const sessionId = (await pool.query('SELECT session_id FROM trip_chat.conversation_active WHERE thread_id = $1', [accountKey])).rows[0]?.session_id;
    if (!sessionId) throw new Error(`no active session for retention fixture account ${id}`);
    return createHash('sha256').update(`suixinfei-trip-conversation-session-v1:${accountKey}:${sessionId}`).digest('hex');
  };
  const counts = async (id: string) => {
    const values: Record<string, number> = {};
    for (const table of ['checkpoints', 'checkpoint_blobs', 'checkpoint_writes']) {
      values[table] = Number((await pool.query(`SELECT count(*) FROM trip_chat.${table} WHERE thread_id = $1`, [await sessionThread(id)])).rows[0].count);
    }
    return values;
  };
  const age = async (id: string) => pool.query(`UPDATE trip_chat.checkpoints
    SET checkpoint = jsonb_set(checkpoint, '{ts}', '"2000-01-01T00:00:00.000Z"') WHERE thread_id = $1`, [await sessionThread(id)]);
  const money = async () => {
    const snapshot: Record<string, unknown[]> = {};
    for (const table of ['trip_ai_attempts', 'trip_ai_days', 'trip_ai_settings']) {
      snapshot[table] = (await pool.query(`SELECT row_to_json(t) AS data FROM ${table} t ORDER BY row_to_json(t)::text`)).rows;
    }
    return snapshot;
  };

  beforeAll(async () => {
    process.env.TRIP_CHAT_DATABASE_URL = database!;
    process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = database!;
    process.env.TRIP_AI_DAILY_LIMIT_CNY = '1';
    await service.read(account());
    await quota.readTripSettings();
    await ledger.summary(database!);
    user = randomUUID();
    await pool.query('INSERT INTO flight_mcp_users (id, name) VALUES ($1, $2)', [user, 'retention-fixture']);
  });

  afterEach(async () => {
    const sessionThreads: string[] = [];
    for (const id of accounts) {
      const accountKey = threadId(id);
      const sessionId = (await pool.query('SELECT session_id FROM trip_chat.conversation_active WHERE thread_id = $1', [accountKey])).rows[0]?.session_id;
      if (sessionId) sessionThreads.push(createHash('sha256').update(`suixinfei-trip-conversation-session-v1:${accountKey}:${sessionId}`).digest('hex'));
    }
    const checkpointThreads = [...accounts.map(threadId), ...sessionThreads];
    for (const table of ['checkpoint_blobs', 'checkpoint_writes', 'checkpoints']) {
      await pool.query(`DELETE FROM trip_chat.${table} WHERE thread_id = ANY($1::text[])`, [checkpointThreads]);
    }
    accounts.length = 0;
    for (const table of usageTables) {
      if (table === 'flight_site_daily_chat' || table === 'flight_mcp_user_daily_usage') {
        await pool.query(`DELETE FROM ${table} WHERE user_id = $1`, [user]);
      } else {
        await pool.query(`DELETE FROM ${table} WHERE day = ANY($1::date[])`, [usageDays]);
      }
    }
    chat.mockClear();
  });

  afterAll(async () => {
    try {
      if (user) await pool.query('DELETE FROM flight_mcp_users WHERE id = $1', [user]);
    } finally {
      await Promise.all([service.onModuleDestroy(), quota.onModuleDestroy(), ledger.onModuleDestroy(),
        ...extraServices.map(next => next.onModuleDestroy()), pool.end()]);
      for (const [key, previous] of [['TRIP_CHAT_DATABASE_URL', priorChat], ['FLIGHT_MCP_QUOTA_DATABASE_URL', priorQuota],
        ['TRIP_AI_DAILY_LIMIT_CNY', priorLimit]]) {
        if (previous === undefined) delete process.env[key!];
        else process.env[key!] = previous;
      }
    }
  });

  it('previews then removes an expired thread and all its checkpoint storage without touching another account', async () => {
    const old = account();
    const recent = account();
    const archived = await service.send(old, { id: 'old', text: '旧会话' }, async () => {});
    const saved = await service.send(recent, { id: 'recent', text: '近期会话' }, async () => {});
    await age(old);
    const before = await counts(old);
    expect(before.checkpoints).toBeGreaterThan(0);
    expect(before.checkpoint_blobs).toBeGreaterThan(0);
    const preview = await run(true);
    expect(preview).toMatchObject({ skipped: false, threads: 1, checkpoints: before.checkpoints,
      blobs: before.checkpoint_blobs, writes: before.checkpoint_writes, usage: 0 });
    expect(preview.bytes).toBeGreaterThan(0);
    expect(await counts(old)).toEqual(before);
    expect(await run()).toMatchObject({ threads: preview.threads, checkpoints: preview.checkpoints,
      blobs: preview.blobs, writes: preview.writes });
    expect(await counts(old)).toEqual({ checkpoints: 0, checkpoint_blobs: 0, checkpoint_writes: 0 });
    await expect(service.read(recent)).resolves.toEqual({ turns: [saved] });
    await expect(run()).resolves.toMatchObject({ threads: 0, checkpoints: 0, blobs: 0, writes: 0 });
    const restored = new TripConversationService(stepAgent(chat) as unknown as TripAgentService);
    extraServices.push(restored);
    const reserve = jest.fn();
    await expect(restored.read(old)).resolves.toEqual({ turns: [archived] });
    await expect(restored.send(old, archived.message, reserve)).resolves.toEqual(archived);
    expect(reserve).not.toHaveBeenCalled();
  });

  it('prunes old active-thread history while preserving restoration, deduplication and the next turn', async () => {
    const id = account();
    const first = await service.send(id, { id: 'first', text: '查去程' }, async () => {});
    const latest = await service.send(id, { id: 'second', text: '再查返程' }, async () => {});
    await pool.query(`WITH history AS (
      SELECT checkpoint_ns, checkpoint_id, row_number() OVER (PARTITION BY checkpoint_ns ORDER BY checkpoint_id DESC) AS n
      FROM trip_chat.checkpoints WHERE thread_id = $1
    ) UPDATE trip_chat.checkpoints c SET checkpoint = jsonb_set(c.checkpoint, '{ts}', '"2000-01-01T00:00:00.000Z"')
      FROM history h WHERE c.thread_id = $1 AND c.checkpoint_ns = h.checkpoint_ns
      AND c.checkpoint_id = h.checkpoint_id AND h.n > 1`, [await sessionThread(id)]);
    const before = await counts(id);
    const preview = await run(true);
    expect(preview.threads).toBe(0);
    expect(preview.checkpoints).toBeGreaterThan(0);
    expect(await counts(id)).toEqual(before);
    const applied = await run();
    expect(applied).toMatchObject({ checkpoints: preview.checkpoints, blobs: preview.blobs, writes: preview.writes });
    expect((await counts(id)).checkpoints).toBe(1);
    const restored = new TripConversationService(stepAgent(chat) as unknown as TripAgentService);
    extraServices.push(restored);
    await expect(restored.read(id)).resolves.toEqual({ turns: [first, latest] });
    const reserve = jest.fn().mockResolvedValue(undefined);
    await expect(restored.send(id, latest.message, reserve)).resolves.toEqual(latest);
    expect(reserve).not.toHaveBeenCalled();
    await restored.send(id, { id: 'third', text: '晚一点出发' }, reserve);
    expect(reserve).toHaveBeenCalledTimes(1);
    await expect(restored.read(id)).resolves.toMatchObject({ turns: [first, latest, { message: { id: 'third' } }] });
    expect(chat.mock.calls.at(-1)![1].turn).toBe(3);
  });

  it('skips a conversation protected by the same transaction advisory lock as its writer', async () => {
    const id = account();
    await service.send(id, { id: 'locked', text: '会话锁测试' }, async () => {});
    await age(id);
    const before = await counts(id);
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [await sessionThread(id)]);
      await expect(run()).resolves.toMatchObject({ threads: 0, checkpoints: 0, blobs: 0, writes: 0 });
      expect(await counts(id)).toEqual(before);
    } finally { await writer.query('ROLLBACK'); writer.release(); }
    await expect(run()).resolves.toMatchObject({ threads: 1 });
  });

  it('skips an overlapping cross-instance sweep instead of waiting for its global lock', async () => {
    const id = account();
    await service.send(id, { id: 'global', text: '任务锁测试' }, async () => {});
    await age(id);
    const before = await counts(id);
    const owner = await pool.connect();
    try {
      await owner.query('BEGIN');
      await owner.query('SELECT pg_advisory_xact_lock(1050901, 40)');
      await expect(run()).resolves.toMatchObject({ skipped: true, threads: 0, checkpoints: 0, blobs: 0, writes: 0, usage: 0 });
      expect(await counts(id)).toEqual(before);
    } finally { await owner.query('ROLLBACK'); owner.release(); }
    await expect(run()).resolves.toMatchObject({ skipped: false, threads: 1 });
  });

  it('rolls back all checkpoint tables when any deletion fails and releases the sweep lock', async () => {
    const id = account();
    await service.send(id, { id: 'rollback', text: '原子清理测试' }, async () => {});
    await age(id);
    const before = await counts(id);
    const name = `retention_${randomUUID().replace(/-/g, '')}`;
    await pool.query(`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF OLD.thread_id = '${await sessionThread(id)}' THEN RAISE EXCEPTION 'fixture deletion failure'; END IF; RETURN OLD; END $$`);
    try {
      await pool.query(`CREATE TRIGGER ${name} BEFORE DELETE ON trip_chat.checkpoints FOR EACH ROW EXECUTE FUNCTION public.${name}()`);
      await expect(run()).rejects.toThrow();
      expect(await counts(id)).toEqual(before);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${name} ON trip_chat.checkpoints`);
      await pool.query(`DROP FUNCTION public.${name}()`);
    }
    await expect(run()).resolves.toMatchObject({ threads: 1 });
  });

  it('uses the Beijing day cutoff for all allowlisted usage tables, preserving users and financial records', async () => {
    for (const table of usageTables) {
      for (const day of usageDays) {
        if (table === 'flight_site_daily_chat' || table === 'flight_mcp_user_daily_usage') {
          await pool.query(`INSERT INTO ${table} (user_id, day, calls) VALUES ($1, $2, 1)`, [user, day]);
        } else {
          await pool.query(`INSERT INTO ${table} (day, calls) VALUES ($1, 1)`, [day]);
        }
      }
    }
    const attemptIds = [randomUUID(), randomUUID(), randomUUID()];
    await pool.query('INSERT INTO trip_ai_days (day, accounted_nano_cny) VALUES ($1, 300)', [fixtureDay]);
    try {
      for (const [index, state] of ['pending', 'unknown', 'settled'].entries()) {
        await pool.query(`INSERT INTO trip_ai_attempts (id, budget_day, started_at, channel, model, tariff_version, state, reserved_nano_cny)
          VALUES ($1, $2, $3, 'chat', 'fixture', 'fixture', $4, 100)`, [attemptIds[index], fixtureDay, new Date('2000-01-01'), state]);
      }
      const beforeMoney = await money();
      const roles = new Set<'chat' | 'usage' | 'budget'>(['chat', 'usage', 'budget']);
      await expect(run(true, roles)).resolves.toMatchObject({ usage: 10 });
      expect((await pool.query('SELECT count(*) FROM flight_site_daily_chat WHERE user_id = $1', [user])).rows[0].count).toBe('4');
      await expect(run(false, roles)).resolves.toMatchObject({ usage: 10 });
      for (const table of usageTables) {
        const result = table === 'flight_site_daily_chat' || table === 'flight_mcp_user_daily_usage'
          ? await pool.query(`SELECT day::text FROM ${table} WHERE user_id = $1 ORDER BY day`, [user])
          : await pool.query(`SELECT day::text FROM ${table} WHERE day = ANY($1::date[]) ORDER BY day`, [usageDays]);
        expect(result.rows.map(row => row.day)).toEqual(['2009-10-04', '2010-01-02']);
      }
      expect((await pool.query('SELECT id FROM flight_mcp_users WHERE id = $1', [user])).rowCount).toBe(1);
      expect(await money()).toEqual(beforeMoney);
      await expect(run(false, roles)).resolves.toMatchObject({ usage: 0 });
    } finally {
      await pool.query('DELETE FROM trip_ai_attempts WHERE id = ANY($1::uuid[])', [attemptIds]);
      await pool.query('DELETE FROM trip_ai_days WHERE day = $1', [fixtureDay]);
    }
  });

  it('does not clean usage or conversations when only the monitoring budget role is configured', async () => {
    const id = account();
    await service.send(id, { id: 'budget', text: '只读角色测试' }, async () => {});
    await age(id);
    await pool.query('INSERT INTO flight_site_daily_chat (user_id, day, calls) VALUES ($1, $2, 1)', [user, fixtureDay]);
    const before = await counts(id);
    const beforeMoney = await money();
    await expect(run(false, new Set(['budget']))).resolves.toMatchObject({ threads: 0, checkpoints: 0, blobs: 0, writes: 0, usage: 0 });
    expect(await counts(id)).toEqual(before);
    expect((await pool.query('SELECT count(*) FROM flight_site_daily_chat WHERE user_id = $1', [user])).rows[0].count).toBe('1');
    expect(await money()).toEqual(beforeMoney);
  });

  it('caps each usage table at 500 deletions per sweep', async () => {
    await pool.query(`INSERT INTO flight_site_daily_chat (user_id, day, calls)
      SELECT $1, $2::date + n, 1 FROM generate_series(0, 500) n`, [user, fixtureDay]);
    await expect(run(true, new Set(['usage']))).resolves.toMatchObject({ usage: 500 });
    expect((await pool.query('SELECT count(*) FROM flight_site_daily_chat WHERE user_id = $1', [user])).rows[0].count).toBe('501');
    await expect(run(false, new Set(['usage']))).resolves.toMatchObject({ usage: 500 });
    expect((await pool.query('SELECT count(*) FROM flight_site_daily_chat WHERE user_id = $1', [user])).rows[0].count).toBe('1');
    await expect(run(false, new Set(['usage']))).resolves.toMatchObject({ usage: 1 });
  });

  it('limits expired-thread collection to 100 candidates per sweep', async () => {
    const template = account();
    await service.send(template, { id: 'batch', text: '分批清理测试' }, async () => {});
    await age(template);
    const templateThread = await sessionThread(template);
    const copies = Array.from({ length: 100 }, () => randomUUID());
    await pool.query(`INSERT INTO trip_chat.checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
      SELECT target, c.checkpoint_ns, c.checkpoint_id, c.parent_checkpoint_id, c.type, c.checkpoint, c.metadata
      FROM trip_chat.checkpoints c CROSS JOIN unnest($2::text[]) target WHERE c.thread_id = $1`, [templateThread, copies]);
    await expect(run(true)).resolves.toMatchObject({ threads: 100 });
    const before = await pool.query('SELECT count(DISTINCT thread_id) FROM trip_chat.checkpoints WHERE thread_id = ANY($1::text[])', [[templateThread, ...copies]]);
    expect(before.rows[0].count).toBe('101');
    await expect(run()).resolves.toMatchObject({ threads: 100 });
    const after = await pool.query('SELECT count(DISTINCT thread_id) FROM trip_chat.checkpoints WHERE thread_id = ANY($1::text[])', [[templateThread, ...copies]]);
    expect(after.rows[0].count).toBe('1');
    await expect(run()).resolves.toMatchObject({ threads: 1 });
  });

  it('rolls back prior table deletes when an in-flight PostgreSQL statement is cancelled', async () => {
    const id = account();
    await service.send(id, { id: 'cancel-active', text: '运行中取消' }, async () => {});
    await age(id);
    const before = await counts(id);
    const name = `retention_${randomUUID().replace(/-/g, '')}`;
    const controller = new AbortController();
    const noticed = jest.fn(() => controller.abort());
    const connections = new Set<PoolClient>();
    const acquire = (client: PoolClient) => { connections.add(client); client.once('notice', noticed); };
    await pool.query(`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF OLD.thread_id = '${await sessionThread(id)}' THEN RAISE NOTICE '${name}'; PERFORM pg_sleep(2); END IF; RETURN OLD; END $$`);
    try {
      await pool.query(`CREATE TRIGGER ${name} BEFORE DELETE ON trip_chat.checkpoints FOR EACH ROW EXECUTE FUNCTION public.${name}()`);
      pool.on('acquire', acquire);
      await expect(sweepPostgres(pool, chatRole, config, now, controller.signal)).rejects.toThrow();
      expect(noticed).toHaveBeenCalled();
      expect(controller.signal.aborted).toBe(true);
    } finally {
      pool.removeListener('acquire', acquire);
      for (const client of connections) client.removeListener('notice', noticed);
      await pool.query(`DROP TRIGGER IF EXISTS ${name} ON trip_chat.checkpoints`);
      await pool.query(`DROP FUNCTION public.${name}()`);
    }
    expect(await counts(id)).toEqual(before);
    await expect(run()).resolves.toMatchObject({ threads: 1 });
  }, 10000);

  it('rejects an already-aborted sweep without mutating checkpoint storage', async () => {
    const id = account();
    await service.send(id, { id: 'abort', text: '取消测试' }, async () => {});
    await age(id);
    const before = await counts(id);
    const controller = new AbortController();
    controller.abort();
    await expect(sweepPostgres(pool, chatRole, config, now, controller.signal)).rejects.toThrow();
    expect(await counts(id)).toEqual(before);
    await expect(run()).resolves.toMatchObject({ threads: 1 });
  });
});
