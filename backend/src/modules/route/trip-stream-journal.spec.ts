import { TripStreamJournal } from './trip-stream-journal';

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
