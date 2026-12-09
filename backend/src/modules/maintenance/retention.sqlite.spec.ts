import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import sqlite3 from 'sqlite3';
import { readRetentionConfig } from './retention.config';
import { sweepSqlite } from './retention.sqlite';

const now = new Date('2026-12-09T16:00:00.000Z');
const expiredLog = '2026-11-09 15:59:59.999';
const logBoundary = '2026-11-09 16:00:00.000';

let directory: string;
let database: string;
let db: DataSource;

const config = (dryRun = false) => readRetentionConfig({
  DATA_RETENTION_ENABLED: 'true',
  DATA_RETENTION_DRY_RUN: String(dryRun),
});
const run = (dryRun = false, signal = new AbortController().signal) =>
  sweepSqlite(database, config(dryRun), now, signal);
const snapshot = async () => ({
  flights: await db.query('SELECT * FROM flights ORDER BY id'),
  cache: await db.query('SELECT * FROM query_cache ORDER BY cacheKey'),
  logs: await db.query('SELECT * FROM crawler_logs ORDER BY id'),
});

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'flight-retention-sqlite-'));
  database = join(directory, 'fixture.db');
  db = await new DataSource({
    type: 'sqlite', database, entities: [], synchronize: false,
    enableWAL: true, busyTimeout: 1000,
  }).initialize();
  await db.query('CREATE TABLE flights (id INTEGER PRIMARY KEY, departureTime DATETIME NOT NULL)');
  await db.query(`CREATE TABLE query_cache (
    cacheKey TEXT PRIMARY KEY, data TEXT NOT NULL, expireAt DATETIME NOT NULL, createdAt DATETIME NOT NULL
  )`);
  await db.query('CREATE TABLE crawler_logs (id INTEGER PRIMARY KEY, status TEXT NOT NULL, createdAt DATETIME NOT NULL)');
  await db.query(`INSERT INTO flights VALUES
    (1, '2026-12-09 23:59:59.999'),
    (2, '2026-12-10 00:00:00.000'),
    (3, '2026-12-11 09:00:00.000')`);
  await db.query(`INSERT INTO query_cache VALUES
    ('expired', '{}', '2026-12-09 15:59:59.999', '2026-12-01 00:00:00.000'),
    ('boundary', '{}', '2026-12-09 16:00:00.000', '2026-12-01 00:00:00.000'),
    ('valid', '{}', '2026-12-10 16:00:00.000', '2026-12-01 00:00:00.000')`);
  await db.query(`INSERT INTO crawler_logs VALUES
    (1, 'success', ?), (2, 'failed', ?), (3, 'running', ?),
    (4, 'success', ?), (5, 'success', '2026-12-09 16:00:00.000'), (6, 'pending', ?)`,
  [expiredLog, expiredLog, expiredLog, logBoundary, expiredLog]);
});

afterEach(async () => {
  if (db?.isInitialized) await db.destroy();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it('cleans expired rows, invalidates every cached plan after flight removal, and preserves current data and running logs', async () => {
  await expect(run()).resolves.toEqual({ flights: 1, cache: 3, logs: 3 });
  const remaining = await snapshot();
  expect(remaining.flights.map((row: { id: number }) => row.id)).toEqual([2, 3]);
  expect(remaining.cache).toEqual([]);
  expect(remaining.logs.map((row: { id: number }) => row.id)).toEqual([3, 4, 5]);
});

it('removes only expired cache when no flight is removed, including the exact UTC expiry boundary', async () => {
  await db.query('DELETE FROM flights WHERE id = 1');
  await expect(run()).resolves.toEqual({ flights: 0, cache: 2, logs: 3 });
  expect((await snapshot()).cache.map((row: { cacheKey: string }) => row.cacheKey)).toEqual(['valid']);
});

it('uses the Beijing date boundary instead of the UTC date or the current time of day', async () => {
  await db.query('DELETE FROM flights');
  await db.query(`INSERT INTO flights VALUES
    (1, '2026-12-09 00:00:00.000'),
    (2, '2026-12-09 23:59:59.999'),
    (3, '2026-12-10 00:00:00.000'),
    (4, '2026-12-10 07:59:59.999')`);
  const beforeMidnight = new Date('2026-12-09T15:59:59.999Z');
  await expect(sweepSqlite(database, config(), beforeMidnight, new AbortController().signal))
    .resolves.toMatchObject({ flights: 0 });
  await expect(run()).resolves.toMatchObject({ flights: 2 });
  expect((await snapshot()).flights.map((row: { id: number }) => row.id)).toEqual([3, 4]);
});

it('honors a custom log retention period without deleting running work', async () => {
  await db.query(`INSERT INTO crawler_logs VALUES (7, 'success', '2026-11-20 16:00:00.000')`);
  const settings = readRetentionConfig({
    DATA_RETENTION_ENABLED: 'true', DATA_RETENTION_DRY_RUN: 'false', DATA_RETENTION_LOG_DAYS: '7',
  });
  await expect(sweepSqlite(database, settings, now, new AbortController().signal))
    .resolves.toMatchObject({ logs: 5 });
  expect((await snapshot()).logs.map((row: { id: number }) => row.id)).toEqual([3, 5]);
});

it('dry-runs the same cleanup counts without issuing deletes or changing rows', async () => {
  const before = await snapshot();
  for (const table of ['flights', 'query_cache', 'crawler_logs']) {
    await db.query(`CREATE TRIGGER reject_${table}_delete BEFORE DELETE ON ${table}
      BEGIN SELECT RAISE(ABORT, 'dry-run must not delete'); END`);
  }
  await expect(run(true)).resolves.toEqual({ flights: 1, cache: 3, logs: 3 });
  expect(await snapshot()).toEqual(before);
});

it('opens dry-run connections with SQLITE_OPEN_READONLY instead of write or create access', async () => {
  const Database = sqlite3.Database;
  const open = jest.spyOn(sqlite3, 'Database').mockImplementation((...args) => Reflect.construct(Database, args));
  try {
    await expect(run(true)).resolves.toEqual({ flights: 1, cache: 3, logs: 3 });
    expect(open).toHaveBeenCalled();
    for (const [, mode] of open.mock.calls) {
      expect(typeof mode).toBe('number');
      expect(Number(mode) & sqlite3.OPEN_READONLY).toBe(sqlite3.OPEN_READONLY);
      expect(Number(mode) & (sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE)).toBe(0);
    }
  } finally {
    open.mockRestore();
  }
});

it('dry-run remains readable while another connection owns the WAL writer lock', async () => {
  const before = await snapshot();
  await db.query('BEGIN IMMEDIATE');
  try {
    await expect(run(true)).resolves.toEqual({ flights: 1, cache: 3, logs: 3 });
  } finally {
    await db.query('ROLLBACK');
  }
  expect(await snapshot()).toEqual(before);
});

it('limits ordinary flight and log deletion batches to 500 rows while invalidating all cache', async () => {
  await db.query('DELETE FROM flights');
  await db.query('DELETE FROM crawler_logs');
  await db.query(`WITH RECURSIVE n(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM n WHERE id < 503)
    INSERT INTO flights SELECT id, '2026-12-01 00:00:00.000' FROM n`);
  await db.query(`WITH RECURSIVE n(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM n WHERE id < 503)
    INSERT INTO crawler_logs SELECT id, 'success', '2026-10-01 00:00:00.000' FROM n`);
  await expect(run(true)).resolves.toEqual({ flights: 500, cache: 3, logs: 500 });
  await expect(run()).resolves.toEqual({ flights: 500, cache: 3, logs: 500 });
  const remaining = await snapshot();
  expect(remaining.flights).toHaveLength(3);
  expect(remaining.logs).toHaveLength(3);
  expect(remaining.cache).toHaveLength(0);
});

it('invalidates more than 500 unexpired cache entries when any flight is removed', async () => {
  await db.query('DELETE FROM query_cache');
  await db.query(`WITH RECURSIVE n(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM n WHERE id < 503)
    INSERT INTO query_cache SELECT CAST(id AS TEXT), '{}', '2026-12-10 16:00:00.000', '2026-12-01 00:00:00.000' FROM n`);
  await expect(run(true)).resolves.toEqual({ flights: 1, cache: 503, logs: 3 });
  expect((await snapshot()).cache).toHaveLength(503);
  await expect(run()).resolves.toEqual({ flights: 1, cache: 503, logs: 3 });
  expect((await snapshot()).cache).toHaveLength(0);
});

it('limits an expired-cache-only deletion batch to 500 rows', async () => {
  await db.query('DELETE FROM flights WHERE id = 1');
  await db.query('DELETE FROM query_cache');
  await db.query(`WITH RECURSIVE n(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM n WHERE id < 503)
    INSERT INTO query_cache SELECT CAST(id AS TEXT), '{}', '2026-12-01 00:00:00.000', '2026-12-01 00:00:00.000' FROM n`);
  await expect(run(true)).resolves.toMatchObject({ flights: 0, cache: 500 });
  await expect(run()).resolves.toMatchObject({ flights: 0, cache: 500 });
  expect((await snapshot()).cache).toHaveLength(3);
});

it('is idempotent after eligible rows have been removed', async () => {
  await run();
  const before = await snapshot();
  await expect(run()).resolves.toEqual({ flights: 0, cache: 0, logs: 0 });
  expect(await snapshot()).toEqual(before);
});

it('rolls back flight removal and cache invalidation if log deletion fails', async () => {
  const before = await snapshot();
  await db.query(`CREATE TRIGGER reject_log_delete BEFORE DELETE ON crawler_logs
    BEGIN SELECT RAISE(ABORT, 'retention log fixture rejected'); END`);
  await expect(run()).rejects.toThrow('retention log fixture rejected');
  expect(await snapshot()).toEqual(before);
});

it('rejects an already-aborted sweep without modifying any table', async () => {
  const before = await snapshot();
  const controller = new AbortController();
  controller.abort();
  await expect(run(false, controller.signal)).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
});

it.each([false, true])('never creates a missing database, including dryRun=%s', async dryRun => {
  const missing = join(directory, 'missing.db');
  await expect(sweepSqlite(missing, config(dryRun), now, new AbortController().signal)).rejects.toThrow();
  await expect(access(missing)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rolls back earlier deletes when cancellation arrives during a sweep', async () => {
  const before = await snapshot();
  const controller = new AbortController();
  const all = sqlite3.Database.prototype.all;
  const intercepted = jest.spyOn(sqlite3.Database.prototype, 'all').mockImplementation(function (this: sqlite3.Database, sql: string, ...args: unknown[]) {
    if (sql.startsWith('DELETE FROM flights')) {
      const done = args.pop() as (error: Error | null, rows: unknown[]) => void;
      args.push((error: Error | null, rows: unknown[]) => { controller.abort(); done(error, rows); });
    }
    return all.call(this, sql, ...args);
  });
  try { await expect(run(false, controller.signal)).rejects.toThrow(); }
  finally { intercepted.mockRestore(); }
  expect(controller.signal.aborted).toBe(true);
  expect(await snapshot()).toEqual(before);
});

it('fails within a bounded interval if another connection holds the writer lock, without partial cleanup', async () => {
  const before = await snapshot();
  await db.query('BEGIN IMMEDIATE');
  const started = performance.now();
  try {
    await expect(run()).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
    expect(performance.now() - started).toBeLessThan(4000);
  } finally {
    await db.query('ROLLBACK');
  }
  expect(await snapshot()).toEqual(before);
}, 10000);
