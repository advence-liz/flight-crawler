import type { Pool } from 'pg';
import type { RetentionConfig } from './retention.config';

export type RetentionRole = 'chat' | 'usage' | 'budget';
const usageTables = ['flight_mcp_daily_quota', 'flight_trip_regression_daily', 'flight_site_daily_email',
  'flight_site_daily_chat', 'flight_mcp_user_daily_usage'];
const oldCheckpoint = `COALESCE(checkpoint->>'ts' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
  AND checkpoint->>'ts' < $2, false)`;

export async function sweepPostgres(pool: Pool, roles: ReadonlySet<RetentionRole>, config: RetentionConfig, now: Date, signal: AbortSignal) {
  signal.throwIfAborted();
  const client = await pool.connect();
  let released = false;
  let transaction = false;
  const abort = () => { if (!released) { released = true; client.release(true); } };
  signal.addEventListener('abort', abort, { once: true });
  const query = async (sql: string, values: unknown[] = []) => {
    signal.throwIfAborted();
    return client.query(sql, values);
  };
  const report = { skipped: false, threads: 0, checkpoints: 0, blobs: 0, writes: 0, usage: 0, bytes: 0 };
  try {
    await query(config.dryRun || (!roles.has('chat') && !roles.has('usage')) ? 'BEGIN READ ONLY' : 'BEGIN');
    transaction = true;
    await query("SET LOCAL statement_timeout = '4s'");
    await query("SET LOCAL lock_timeout = '1s'");
    report.bytes = Number((await query('SELECT pg_database_size(current_database()) AS bytes')).rows[0].bytes);
    if (!(await query('SELECT pg_try_advisory_xact_lock(1050901, 40) AS locked')).rows[0].locked) {
      report.skipped = true;
      return report;
    }
    const exists = async (table: string) => Boolean((await query('SELECT to_regclass($1) AS name', [table])).rows[0].name);
    if (roles.has('chat') && await exists('trip_chat.checkpoints')
      && await exists('trip_chat.checkpoint_blobs') && await exists('trip_chat.checkpoint_writes')) {
      const cutoff = new Date(now.getTime() - config.conversationDays * 86400_000).toISOString();
      const candidates = await query(`WITH ranked AS (
        SELECT thread_id, ${oldCheckpoint.replace(/\$2/g, '$1')} AS old,
          row_number() OVER (PARTITION BY thread_id, checkpoint_ns ORDER BY checkpoint_id DESC) AS n
        FROM trip_chat.checkpoints
      ) SELECT thread_id FROM ranked GROUP BY thread_id
        HAVING bool_and(old) OR bool_or(old AND n > 1) ORDER BY thread_id LIMIT 100`, [cutoff]);
      for (const { thread_id: thread } of candidates.rows) {
        if (!(await query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked', [thread])).rows[0].locked) continue;
        const expired = Boolean((await query(`SELECT bool_and(${oldCheckpoint}) AS expired
          FROM trip_chat.checkpoints WHERE thread_id = $1`, [thread, cutoff])).rows[0].expired);
        const cte = `WITH ranked AS (
          SELECT *, ${oldCheckpoint} AS old,
            row_number() OVER (PARTITION BY checkpoint_ns ORDER BY checkpoint_id DESC) AS n
          FROM trip_chat.checkpoints WHERE thread_id = $1
        ), doomed AS (SELECT * FROM ranked WHERE old AND ($3::boolean OR n > 1)),
        retained AS (SELECT * FROM ranked WHERE NOT (old AND ($3::boolean OR n > 1)))`;
        const values = [thread, cutoff, expired];
        const clean = async (table: string, where: string) => {
          const result = await query(config.dryRun
            ? `${cte} SELECT count(*) FROM trip_chat.${table} t WHERE ${where}`
            : `${cte} DELETE FROM trip_chat.${table} t WHERE ${where}`, values);
          return config.dryRun ? Number(result.rows[0].count) : result.rowCount ?? 0;
        };
        report.blobs += await clean('checkpoint_blobs', `t.thread_id = $1 AND NOT EXISTS (
          SELECT 1 FROM retained r, jsonb_each_text(r.checkpoint->'channel_versions') v
          WHERE r.checkpoint_ns = t.checkpoint_ns AND v.key = t.channel AND v.value = t.version)`);
        // Older checkpoint formats restore pending sends from their parent's writes.
        report.writes += await clean('checkpoint_writes', `t.thread_id = $1 AND NOT EXISTS (
          SELECT 1 FROM retained r WHERE r.checkpoint_ns = t.checkpoint_ns
          AND (r.checkpoint_id = t.checkpoint_id OR r.parent_checkpoint_id = t.checkpoint_id))`);
        report.checkpoints += await clean('checkpoints', `t.thread_id = $1 AND EXISTS (
          SELECT 1 FROM doomed d WHERE d.checkpoint_ns = t.checkpoint_ns AND d.checkpoint_id = t.checkpoint_id)`);
        if (expired) report.threads++;
      }
    }
    if (roles.has('usage')) {
      const cutoff = new Date(now.getTime() + 8 * 3600_000 - config.usageDays * 86400_000).toISOString().slice(0, 10);
      for (const table of usageTables) {
        if (!await exists(`public.${table}`)) continue;
        const selected = `SELECT ctid FROM public.${table} WHERE day < $1::date ORDER BY day LIMIT 500`;
        const result = await query(config.dryRun
          ? `SELECT count(*) FROM (${selected}) expired`
          : `DELETE FROM public.${table} WHERE ctid IN (${selected})`, [cutoff]);
        report.usage += config.dryRun ? Number(result.rows[0].count) : result.rowCount ?? 0;
      }
    }
    signal.throwIfAborted();
    await query('COMMIT');
    transaction = false;
    return report;
  } finally {
    signal.removeEventListener('abort', abort);
    if (!released) {
      try { if (transaction) await client.query('ROLLBACK'); }
      finally { released = true; client.release(); }
    }
  }
}
