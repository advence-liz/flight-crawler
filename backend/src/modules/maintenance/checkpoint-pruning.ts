import type { Pool, PoolClient } from 'pg';

export interface CheckpointPruningOptions {
  dryRun: boolean;
  minAgeHours: number;
  keepLatest: number;
  maxThreads: number;
  maxCheckpoints: number;
  authorize?: () => Promise<void>;
}

// Counts describe only the existing bounded candidate query and metadata inspection,
// never total database/thread size. Each skipped thread gets one reason; oversized
// threads take precedence, then the first rejected row in inspection order.
export interface CheckpointPruningCounts {
  candidateThreads: number;
  inspectedThreads: number;
  inspectedCheckpoints: number;
  busyThreads: number;
  malformedThreads: number;
  unsupportedThreads: number;
  oversizedThreads: number;
  noEligibleThreads: number;
  deferredThreads: number;
}
export type CheckpointPruningDiagnostics = CheckpointPruningCounts | { passSkipReason: 'busy' | 'missing-tables' };

export interface CheckpointPruningReport {
  skipped: boolean;
  threads: number;
  checkpoints: number;
  blobs: number;
  writes: number;
  diagnostics?: CheckpointPruningDiagnostics;
}

// Independently bound inspected metadata and auxiliary deletion, not just checkpoints.
const MAX_THREAD_CHECKPOINTS = 10_000;
const MAX_AUXILIARY_ROWS = 10_000;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const bounded = (value: number, min: number, max: number) => Number.isSafeInteger(value) && value >= min && value <= max;
const cancelled = () => new Error('Checkpoint pruning cancelled');
const checkSignal = (signal: AbortSignal) => { if (signal.aborted) throw cancelled(); };

interface CheckpointRow {
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id: string | null;
  checkpoint: unknown;
  metadata: unknown;
}

function checkpointSkipReason(row: CheckpointRow): 'malformedThreads' | 'unsupportedThreads' | undefined {
  if (typeof row.checkpoint_ns !== 'string' || typeof row.checkpoint_id !== 'string' || !row.checkpoint_id
    || (row.parent_checkpoint_id !== null && typeof row.parent_checkpoint_id !== 'string')
    || !object(row.metadata) || !object(row.checkpoint)) return 'malformedThreads';
  const { source, step, parents, counters_since_delta_snapshot: delta } = row.metadata;
  if (!['input', 'loop', 'update', 'fork'].includes(source as string) || !Number.isSafeInteger(step)
    || !object(parents)) return 'malformedThreads';
  // Subgraph parent configurations and delta channels restore ancestor chains,
  // not just channel_versions. Decline them until their references are supported.
  if (Object.keys(parents).length > 0 || delta !== undefined) return 'unsupportedThreads';
  const { ts, channel_versions: versions } = row.checkpoint;
  if (typeof ts !== 'string' || !ISO_TIMESTAMP.test(ts) || !Number.isFinite(Date.parse(ts))
    || new Date(ts).toISOString() !== ts || !object(versions)) return 'malformedThreads';
  return Object.values(versions).every(version =>
    (typeof version === 'string' && version.length > 0)
    || (typeof version === 'number' && Number.isFinite(version))) ? undefined : 'malformedThreads';
}

/** Only checkpoint storage is eligible; history, memory, tombstones and ledgers are never modified. */
export async function pruneCheckpoints(
  pool: Pool, options: CheckpointPruningOptions, now: Date, signal: AbortSignal,
): Promise<CheckpointPruningReport> {
  if (!options || typeof options.dryRun !== 'boolean' || !bounded(options.minAgeHours, 1, 87_600)
    || !bounded(options.keepLatest, 2, 100) || !bounded(options.maxThreads, 1, 50)
    || !bounded(options.maxCheckpoints, 1, 1000)
    || (options.authorize !== undefined && typeof options.authorize !== 'function')
    || !(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error('Invalid checkpoint pruning options');
  }
  const cutoffDate = new Date(now.getTime() - options.minAgeHours * 3600_000);
  if (!Number.isFinite(cutoffDate.getTime()) || !ISO_TIMESTAMP.test(cutoffDate.toISOString())) {
    throw new Error('Invalid checkpoint pruning options');
  }
  checkSignal(signal);
  const cutoff = cutoffDate.toISOString();
  const report: CheckpointPruningReport = { skipped: false, threads: 0, checkpoints: 0, blobs: 0, writes: 0 };
  let client: PoolClient | undefined;
  let released = false;
  let transaction = false;
  let rejectAbort: (error: Error) => void = () => {};
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  // Destruction uses pg's public API: disconnect rolls back the transaction and
  // releases advisory locks, including when a server statement is still running.
  const abort = () => {
    if (client && !released) { released = true; client.release(true); }
    rejectAbort(cancelled());
  };
  signal.addEventListener('abort', abort, { once: true });
  const query = async (sql: string, values: unknown[] = []) => {
    checkSignal(signal);
    const result = await Promise.race([client!.query(sql, values), aborted]);
    checkSignal(signal);
    return result;
  };
  const authorize = async () => {
    checkSignal(signal);
    if (options.authorize) await Promise.race([options.authorize(), aborted]);
    checkSignal(signal);
  };
  try {
    const acquiring = pool.connect().then(connection => {
      if (signal.aborted) { connection.release(true); throw cancelled(); }
      client = connection;
      return connection;
    });
    await Promise.race([acquiring, aborted]);
    checkSignal(signal);
    await query(options.dryRun ? 'BEGIN READ ONLY' : 'BEGIN');
    transaction = true;
    await query("SET LOCAL statement_timeout = '4s'");
    await query("SET LOCAL lock_timeout = '1s'");
    if (!(await query('SELECT pg_try_advisory_xact_lock(1050901, 40) AS locked')).rows[0].locked) {
      report.skipped = true;
      report.diagnostics = { passSkipReason: 'busy' };
      return report;
    }
    await authorize();
    checkSignal(signal);
    const tables = await query(`SELECT to_regclass('trip_chat.checkpoints') AS checkpoints,
      to_regclass('trip_chat.checkpoint_blobs') AS blobs, to_regclass('trip_chat.checkpoint_writes') AS writes`);
    if (!tables.rows[0].checkpoints || !tables.rows[0].blobs || !tables.rows[0].writes) {
      report.skipped = true;
      report.diagnostics = { passSkipReason: 'missing-tables' };
      return report;
    }
    const candidates = await query(`WITH ranked AS (
      SELECT thread_id, checkpoint, row_number() OVER (
        PARTITION BY thread_id, checkpoint_ns ORDER BY checkpoint_id DESC) AS n
      FROM trip_chat.checkpoints
    ) SELECT DISTINCT thread_id FROM ranked WHERE n > $1
      AND checkpoint->>'ts' < $2 ORDER BY thread_id LIMIT $3`, [options.keepLatest, cutoff, options.maxThreads]);
    const diagnostics: CheckpointPruningCounts = {
      candidateThreads: candidates.rows.length, inspectedThreads: 0, inspectedCheckpoints: 0,
      busyThreads: 0, malformedThreads: 0, unsupportedThreads: 0, oversizedThreads: 0,
      noEligibleThreads: 0, deferredThreads: 0,
    };
    report.diagnostics = diagnostics;
    for (const { thread_id: thread } of candidates.rows) {
      if (report.checkpoints >= options.maxCheckpoints) {
        diagnostics.deferredThreads = diagnostics.candidateThreads - diagnostics.inspectedThreads - diagnostics.busyThreads;
        break;
      }
      if (!(await query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked', [thread])).rows[0].locked) {
        diagnostics.busyThreads++;
        continue;
      }
      await authorize();
      checkSignal(signal);
      // Validate ALL reference metadata, including newer/other-namespace rows.
      // Oversized or malformed threads fail closed rather than guessing references.
      const inspected = await query(`SELECT checkpoint_ns, checkpoint_id, parent_checkpoint_id,
        jsonb_build_object('ts', checkpoint->'ts', 'channel_versions', checkpoint->'channel_versions') AS checkpoint,
        metadata FROM trip_chat.checkpoints WHERE thread_id = $1
        ORDER BY checkpoint_ns, checkpoint_id DESC LIMIT $2`, [thread, MAX_THREAD_CHECKPOINTS + 1]);
      const rows = inspected.rows as CheckpointRow[];
      diagnostics.inspectedThreads++;
      // Includes the single overflow sentinel row, not unqueried thread rows.
      diagnostics.inspectedCheckpoints += rows.length;
      if (rows.length > MAX_THREAD_CHECKPOINTS) { diagnostics.oversizedThreads++; continue; }
      let reason: ReturnType<typeof checkpointSkipReason>;
      for (const row of rows) {
        reason = checkpointSkipReason(row);
        if (reason) break;
      }
      if (reason) { diagnostics[reason]++; continue; }
      const rank = new Map<string, number>();
      const doomed: { checkpoint_ns: string; checkpoint_id: string }[] = [];
      for (const row of rows) {
        const n = (rank.get(row.checkpoint_ns) ?? 0) + 1;
        rank.set(row.checkpoint_ns, n);
        if (n > options.keepLatest && (row.checkpoint as Record<string, string>).ts < cutoff
          && doomed.length < options.maxCheckpoints - report.checkpoints) {
          doomed.push({ checkpoint_ns: row.checkpoint_ns, checkpoint_id: row.checkpoint_id });
        }
      }
      if (!doomed.length) { diagnostics.noEligibleThreads++; continue; }
      // Freeze the bounded reference sets once per statement. Inlining them
      // can rescan the doomed JSON and checkpoints for every auxiliary row.
      const cte = `WITH doomed AS MATERIALIZED (
        SELECT * FROM jsonb_to_recordset($2::jsonb) AS d(checkpoint_ns text, checkpoint_id text)
      ), retained AS MATERIALIZED (
        SELECT c.* FROM trip_chat.checkpoints c WHERE c.thread_id = $1 AND NOT EXISTS (
          SELECT 1 FROM doomed d WHERE d.checkpoint_ns = c.checkpoint_ns AND d.checkpoint_id = c.checkpoint_id)
      )`;
      const values = [thread, JSON.stringify(doomed)];
      const clean = async (table: 'checkpoint_blobs' | 'checkpoint_writes' | 'checkpoints', predicate: string, limit: number) => {
        if (!limit) return 0;
        const selected = `${cte}, selected AS (
          SELECT t.ctid FROM trip_chat.${table} t WHERE t.thread_id = $1 AND ${predicate} LIMIT $3
        )`;
        if (!options.dryRun) await authorize();
        const result = await query(options.dryRun
          ? `${selected} SELECT count(*) FROM selected`
          : `${selected} DELETE FROM trip_chat.${table} t USING selected s WHERE t.ctid = s.ctid`, [...values, limit]);
        return options.dryRun ? Number(result.rows[0].count) : result.rowCount ?? 0;
      };
      report.blobs += await clean('checkpoint_blobs', `NOT EXISTS (
        SELECT 1 FROM retained r, jsonb_each_text(r.checkpoint->'channel_versions') v
        WHERE r.checkpoint_ns = t.checkpoint_ns AND v.key = t.channel AND v.value = t.version
      )`, MAX_AUXILIARY_ROWS - report.blobs);
      // The SDK pending-sends query matches parent ids across namespaces. Keep
      // both direct writes and ALL retained parents, not merely the latest parent.
      report.writes += await clean('checkpoint_writes', `NOT EXISTS (
        SELECT 1 FROM retained r WHERE r.checkpoint_id = t.checkpoint_id OR r.parent_checkpoint_id = t.checkpoint_id
      )`, MAX_AUXILIARY_ROWS - report.writes);
      report.checkpoints += await clean('checkpoints', `EXISTS (
        SELECT 1 FROM doomed d WHERE d.checkpoint_ns = t.checkpoint_ns AND d.checkpoint_id = t.checkpoint_id
      )`, doomed.length);
      report.threads++;
    }
    await query('COMMIT');
    transaction = false;
    return report;
  } catch {
    // Neither driver errors, connection URLs, record values nor abort reasons escape.
    throw signal.aborted ? cancelled() : new Error('Checkpoint pruning failed');
  } finally {
    signal.removeEventListener('abort', abort);
    if (client && !released) {
      try { if (transaction) await client.query('ROLLBACK'); }
      catch { released = true; client.release(true); }
      finally { if (!released) { released = true; client.release(); } }
    }
  }
}
