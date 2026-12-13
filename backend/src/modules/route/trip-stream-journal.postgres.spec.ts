import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { TripStreamJournal, type TripStreamEnvelope } from './trip-stream-journal';

const database = process.env.TEST_TRIP_AI_DATABASE_URL;
if (database) {
  let valid = false;
  try {
    const url = new URL(database);
    valid = ['postgres:', 'postgresql:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && url.pathname === '/flight_regression_test' && !url.search && !url.hash;
  } catch { /* Never expose an invalid connection string. */ }
  if (!valid) throw new Error('Disposable loopback test database required');
}

(database ? describe : describe.skip)('incremental journal reads with real PostgreSQL', () => {
  const pool = new Pool({ connectionString: database, max: 2, connectionTimeoutMillis: 3000, statement_timeout: 4000 });
  let now = 1000;
  const journal = new TripStreamJournal(pool, () => now);
  const accounts: string[] = [];
  const key = () => {
    const account = randomUUID(); accounts.push(account);
    return { account, request: randomUUID(), session: randomUUID() };
  };
  beforeAll(async () => {
    await pool.query('CREATE SCHEMA IF NOT EXISTS trip_chat');
    await journal.setup();
  });
  beforeEach(() => { now = 1000; });
  afterEach(async () => {
    jest.restoreAllMocks();
    if (accounts.length) await pool.query('DELETE FROM trip_chat.stream_requests WHERE account = ANY($1::text[])', [accounts.splice(0)]);
  });
  afterAll(async () => { await pool.end(); });

  it('transfers only the final unseen frame or empty terminal metadata from a large existing journal', async () => {
    const input = key();
    const owner = await journal.begin(input);
    const frames: TripStreamEnvelope[] = Array.from({ length: 2000 }, (_, index) => ({
      id: index + 1, requestId: input.request,
      event: index === 1999 ? { type: 'result', sessionId: input.session, reply: { text: 'complete' } }
        : { type: 'text-delta', delta: 'synthetic '.repeat(80) },
    }));
    const payload = JSON.stringify(frames);
    expect(Buffer.byteLength(payload)).toBeGreaterThan(1_000_000);
    await pool.query(`UPDATE trip_chat.stream_requests SET events=$4::jsonb, bytes=$5, terminal=true
      WHERE account=$1 AND session=$2 AND request=$3`, [input.account, input.session, input.request, payload, Buffer.byteLength(payload)]);
    const query = jest.spyOn(pool, 'query');
    const tail = await journal.read(input.account, input.request, input.session, 1999);
    expect(tail).toEqual({ owner, sessionId: input.session, terminal: true, events: frames.slice(1999) });
    const wire = await (query.mock.results[0].value as Promise<{ rows: { events: TripStreamEnvelope[]; event_count: number }[] }>);
    expect(wire.rows[0].event_count).toBe(2000);
    expect(wire.rows[0].events).toEqual(frames.slice(1999));
    expect(Buffer.byteLength(JSON.stringify(wire.rows))).toBeLessThan(1024);
    await expect(journal.read(input.account, input.request, input.session, 2000)).resolves.toMatchObject({ terminal: true, events: [] });
    await expect(journal.read(input.account, input.request, input.session, 2001)).rejects.toMatchObject({ status: 400 });
    const invalidWire = await (query.mock.results[2].value as Promise<{ rows: { events: TripStreamEnvelope[] }[] }>);
    expect(invalidWire.rows[0].events).toEqual([]);
    expect(await journal.begin(input)).toBeNull();
  });

  it('keeps active empty polls and subsequent appended frames consistent without restarting a producer', async () => {
    const input = key();
    const owner = (await journal.begin(input))!;
    const start = await journal.append(input, owner, { type: 'start', sessionId: input.session });
    await expect(journal.read(input.account, input.request, input.session, 1)).resolves.toMatchObject({ terminal: false, events: [] });
    const next = await journal.append(input, owner, { type: 'text-delta', delta: 'new' });
    const final = await journal.append(input, owner, { type: 'result', sessionId: input.session, reply: { text: 'new' } });
    await expect(journal.read(input.account, input.request, input.session, 1)).resolves.toMatchObject({ terminal: true, events: [next, final] });
    await expect(journal.read(input.account, input.request, undefined, 0)).resolves.toMatchObject({ events: [start, next, final] });
    expect(await journal.begin(input)).toBeNull();
    expect(await journal.append(input, 'stale-owner', { type: 'text-delta', delta: 'not stored' })).toBeNull();
  });

  it('preserves account/session isolation, ambiguity, expiry precedence and untouched read payloads', async () => {
    const input = key();
    const owner = (await journal.begin(input))!;
    await journal.append(input, owner, { type: 'text-delta', delta: 'private synthetic text' });
    const original = (await pool.query('SELECT events, bytes FROM trip_chat.stream_requests WHERE account=$1', [input.account])).rows;
    await expect(journal.read(randomUUID(), input.request, input.session, 0)).rejects.toMatchObject({ status: 404 });
    await expect(journal.read(input.account, input.request, randomUUID(), 0)).rejects.toMatchObject({ status: 404 });
    await journal.begin({ ...input, session: randomUUID() });
    await expect(journal.read(input.account, input.request, undefined, 0)).rejects.toMatchObject({ status: 409 });
    now += 7 * 86400_000 + 1;
    const query = jest.spyOn(pool, 'query');
    await expect(journal.read(input.account, input.request, input.session, 999)).rejects.toMatchObject({ status: 410 });
    const wire = await (query.mock.results[0].value as Promise<{ rows: { events: TripStreamEnvelope[] }[] }>);
    expect(wire.rows[0].events).toEqual([]);
    const stored = (await pool.query('SELECT events, bytes FROM trip_chat.stream_requests WHERE account=$1 AND session=$2', [input.account, input.session])).rows;
    expect(stored).toEqual(original);
    expect(await journal.begin(input)).toBeNull();
  });
});
