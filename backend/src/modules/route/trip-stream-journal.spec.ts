import { TripStreamJournal } from './trip-stream-journal';
import type { Pool } from 'pg';

it('reads only SQL-filtered new events while validating the cursor against the full event count', async () => {
  const frame = { id: 100, requestId: 'request', event: { type: 'text-delta', delta: 'new' } };
  const query = jest.fn().mockResolvedValue({ rows: [{ owner: 'owner', events: [frame], event_count: 100,
    bytes: 1000000, terminal: false, expires: 1000, session: 'session' }] });
  const journal = new TripStreamJournal({ query } as unknown as Pool, () => 0);
  await expect(journal.read('account', 'request', 'session', 99)).resolves.toMatchObject({ events: [frame], terminal: false });
  const [sql, params] = query.mock.calls[0];
  expect(sql).toContain('jsonb_path_query_array');
  expect(sql).toContain('jsonb_array_length(events) AS event_count');
  expect(params).toEqual(['account', 'request', 'session', 99, 0]);
  query.mockResolvedValueOnce({ rows: [{ owner: 'owner', events: [], event_count: 100, terminal: true, expires: 1000, session: 'session' }] });
  await expect(journal.read('account', 'request', 'session', 100)).resolves.toMatchObject({ events: [], terminal: true });
  await expect(journal.read('account', 'request', 'session', 101)).rejects.toMatchObject({ status: 400 });
});

it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid cursors before reading PostgreSQL: %s', async after => {
  const query = jest.fn();
  const journal = new TripStreamJournal({ query } as unknown as Pool);
  await expect(journal.read('account', 'request', 'session', after)).rejects.toMatchObject({ status: 400 });
  expect(query).not.toHaveBeenCalled();
});

it('durably orders, isolates, deduplicates terminal events and fences stale producers', async () => {
  const journal = new TripStreamJournal();
  const key = { account: 'account-a', session: 'session-a', request: 'request' };
  const producer = await journal.begin(key);
  await journal.append(key, producer!, { type: 'start', sessionId: key.session });
  await journal.append(key, producer!, { type: 'text-delta', delta: '答复' });
  await journal.append(key, producer!, { type: 'result', sessionId: key.session, reply: { text: '答复' } });
  expect(await journal.begin(key)).toBeNull();
  expect(await journal.append(key, producer!, { type: 'error', message: 'late' })).toBeNull();
  expect(await journal.append(key, 'stale', { type: 'text-delta', delta: 'late' })).toBeNull();
  expect((await journal.read('account-a', 'request', 'session-a', 1)).events.map(event => event.id)).toEqual([2, 3]);
  await expect(journal.read('account-b', 'request', 'session-a', 0)).rejects.toMatchObject({ status: 404 });
  await expect(journal.read('account-a', 'request', 'session-b', 0)).rejects.toMatchObject({ status: 404 });
  const other = { ...key, session: 'session-b' };
  expect(await journal.begin(other)).not.toBeNull();
  await expect(journal.read('account-a', 'request', undefined, 0)).rejects.toMatchObject({ status: 409 });
});

it('bounds request events and expires cursors without permitting paid restarts', async () => {
  let now = 0;
  const journal = new TripStreamJournal(undefined, () => now, 3, 2000);
  const key = { account: 'a', session: 's', request: 'r' };
  const producer = (await journal.begin(key))!;
  await journal.append(key, producer, { type: 'start', sessionId: 's' });
  await journal.append(key, producer, { type: 'text-delta', delta: 'a' });
  await expect(journal.append(key, producer, { type: 'text-delta', delta: 'b' })).rejects.toMatchObject({ status: 503 });
  await journal.append(key, producer, { type: 'error', message: 'STREAM_UNAVAILABLE' });
  await expect(journal.read('a', 'r', 's', 4)).rejects.toMatchObject({ status: 400 });
  now = 7 * 24 * 60 * 60 * 1000 + 1;
  await expect(journal.read('a', 'r', 's', 0)).rejects.toMatchObject({ status: 410 });
  expect(await journal.begin(key)).toBeNull();
});
