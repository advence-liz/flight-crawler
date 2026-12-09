import sqlite3 from 'sqlite3';
import type { RetentionConfig } from './retention.config';

export async function sweepSqlite(databaseFile: string, config: RetentionConfig, now: Date, signal: AbortSignal) {
  signal.throwIfAborted();
  const db = await new Promise<sqlite3.Database>((resolve, reject) => {
    const connection = new sqlite3.Database(databaseFile, config.dryRun ? sqlite3.OPEN_READONLY : sqlite3.OPEN_READWRITE,
      error => error ? reject(error) : resolve(connection));
  });
  db.configure('busyTimeout', 1000);
  const interrupt = () => db.interrupt();
  signal.addEventListener('abort', interrupt, { once: true });
  const exec = (sql: string) => new Promise<void>((resolve, reject) => db.exec(sql, error => error ? reject(error) : resolve()));
  const rows = async (sql: string, params: unknown[] = []): Promise<{ count: number }[]> => {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => db.all<{ count: number }>(sql, params, (error, result) => error ? reject(error) : resolve(result)));
  };
  let transaction = false;
  try {
    signal.throwIfAborted();
    await exec(config.dryRun ? 'BEGIN' : 'BEGIN IMMEDIATE');
    transaction = true;
    const today = new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
    const cutoff = new Date(now.getTime() - config.logDays * 86400_000).toISOString();
    const clean = async (table: string, where: string, params: unknown[], limit = true) => {
      const exists = await rows('SELECT count(*) AS count FROM sqlite_master WHERE type = ? AND name = ?', ['table', table]);
      if (!exists[0].count) return 0;
      const selected = `SELECT rowid FROM ${table} WHERE ${where}${limit ? ' ORDER BY rowid LIMIT 500' : ''}`;
      const count = (await rows(`SELECT count(*) AS count FROM (${selected})`, params))[0].count;
      if (!config.dryRun && count) await rows(`DELETE FROM ${table} WHERE rowid IN (${selected})`, params);
      return count;
    };
    const flights = await clean('flights', 'date(departureTime) < ?', [today]);
    const cache = flights
      ? await clean('query_cache', '1 = 1', [], false)
      : await clean('query_cache', 'julianday(expireAt) <= julianday(?)', [now.toISOString()]);
    const logs = await clean('crawler_logs', "status <> 'running' AND julianday(createdAt) < julianday(?)", [cutoff]);
    signal.throwIfAborted();
    await exec(config.dryRun ? 'ROLLBACK' : 'COMMIT');
    transaction = false;
    return { flights, cache, logs };
  } finally {
    signal.removeEventListener('abort', interrupt);
    try { if (transaction) await exec('ROLLBACK'); }
    finally { await new Promise<void>((resolve, reject) => db.close(error => error ? reject(error) : resolve())); }
  }
}
