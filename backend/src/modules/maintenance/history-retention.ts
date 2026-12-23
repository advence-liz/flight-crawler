import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { HISTORY_TOMBSTONE_KIND } from '../route/trip-history-expiry';

export type HistoryExpiryOptions = { dryRun: boolean; days: number; maxThreads: number; maxTurns: number; authorize?: () => Promise<void> };
export type HistoryExpiryReport = { dryRun: boolean; candidateThreads: number; expiredTurns: number; backfilledTurns: number;
  legacyCopies: number; streamPayloads: number; checkpointThreads: number; busyThreads: number; pendingThreads: number; failedThreads: number };
type ExpiringTurn = { session_id: string; sequence: string; message_id: string; text: string };

export async function setupHistoryExpiry(pool: Pool) {
  await pool.query(`ALTER TABLE trip_chat.conversation_turns ADD COLUMN IF NOT EXISTS recorded_at timestamptz;
    ALTER TABLE trip_chat.conversation_turns ALTER COLUMN recorded_at SET DEFAULT clock_timestamp();
    CREATE INDEX IF NOT EXISTS conversation_turns_expiry ON trip_chat.conversation_turns(recorded_at,thread_id,session_id)
      WHERE value->>'kind' IS DISTINCT FROM 'expired-trip-history-v1';
    CREATE TABLE IF NOT EXISTS trip_chat.history_retention_inspections(thread_id text PRIMARY KEY, inspected_at timestamptz NOT NULL)`);
}

export async function expireHistory(pool: Pool, options: HistoryExpiryOptions, now = new Date(), signal?: AbortSignal): Promise<HistoryExpiryReport> {
  if (typeof options.dryRun !== 'boolean' || options.days !== 90 || !Number.isInteger(options.maxThreads) || options.maxThreads < 1 || options.maxThreads > 50
    || !Number.isInteger(options.maxTurns) || options.maxTurns < 1 || options.maxTurns > 100 || !Number.isFinite(now.getTime())) throw new Error('Invalid history retention options');
  signal?.throwIfAborted(); await options.authorize?.();
  const report: HistoryExpiryReport = { dryRun: options.dryRun, candidateThreads: 0, expiredTurns: 0, backfilledTurns: 0,
    legacyCopies: 0, streamPayloads: 0, checkpointThreads: 0, busyThreads: 0, pendingThreads: 0, failedThreads: 0 };
  const cutoff = new Date(now.getTime() - options.days * 86400000);
  const query = async (client: PoolClient, sql: string, values: unknown[] = []) => { signal?.throwIfAborted(); const result = await client.query(sql, values); signal?.throwIfAborted(); return result; };
  const lease = await pool.connect();
  try {
    if (!(await query(lease, 'SELECT pg_try_advisory_lock(1050901,43) AS locked')).rows[0]?.locked) { report.busyThreads++; return report; }
    const hasStore = Boolean((await query(lease, "SELECT to_regclass('trip_chat.store') AS store")).rows[0]?.store);
    const legacySource = `SELECT s.*,split_part(s.namespace_path,':',2) AS thread_id,split_part(s.namespace_path,':',3) AS session_id
      FROM trip_chat.store s WHERE s.namespace_path ~ '^tripturns:[^:]+:[^:]+$' AND s.key ~ '^[1-9][0-9]{0,17}$'
      AND s.created_at<$1 AND s.value->>'kind' IS DISTINCT FROM $2
      AND EXISTS(SELECT 1 FROM trip_chat.store h WHERE h.namespace_path='tripconversations:'||split_part(s.namespace_path,':',2)
        AND h.key=split_part(s.namespace_path,':',3))
      AND NOT EXISTS(SELECT 1 FROM trip_chat.conversation_turns t WHERE t.thread_id=split_part(s.namespace_path,':',2)
        AND t.session_id=split_part(s.namespace_path,':',3) AND t.sequence=s.key::bigint)`;
    const candidates = (await query(lease, `WITH sources AS (
      SELECT t.thread_id FROM trip_chat.conversation_turns t WHERE (t.recorded_at IS NULL OR t.recorded_at<$1)
        AND t.value->>'kind' IS DISTINCT FROM $2 ${hasStore ? `UNION SELECT l.thread_id FROM (${legacySource}) l` : ''}
      ) SELECT t.thread_id,COALESCE(i.inspected_at,'epoch'::timestamptz) AS inspected_at FROM sources t
      LEFT JOIN trip_chat.history_retention_inspections i ON i.thread_id=t.thread_id
      GROUP BY t.thread_id,i.inspected_at ORDER BY inspected_at,t.thread_id LIMIT $3`, [cutoff, HISTORY_TOMBSTONE_KIND, options.maxThreads])).rows;
    report.candidateThreads = candidates.length;
    for (const { thread_id: thread } of candidates) {
      if (!(await query(lease, 'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [thread])).rows[0]?.locked) { report.busyThreads++; continue; }
      let authorizationError: unknown;
      const authorize = async () => { try { await options.authorize?.(); } catch (error) { authorizationError = error; throw error; } };
      try {
        await authorize();
        if (!options.dryRun) await query(lease, `INSERT INTO trip_chat.history_retention_inspections(thread_id,inspected_at) VALUES($1,clock_timestamp())
          ON CONFLICT(thread_id) DO UPDATE SET inspected_at=EXCLUDED.inspected_at`, [thread]);
        const tables = (await query(lease, `SELECT to_regclass('trip_chat.checkpoints') AS checkpoints,
          to_regclass('trip_chat.checkpoint_blobs') AS blobs,to_regclass('trip_chat.checkpoint_writes') AS writes,
          to_regclass('trip_chat.store') AS store,to_regclass('trip_chat.stream_requests') AS streams`)).rows[0];
        let cached: Record<string, unknown> | undefined;
        let checkpointThread = thread;
        const checkpointTables = [tables.checkpoints, tables.blobs, tables.writes];
        if (checkpointTables.some(Boolean)) {
          if (!checkpointTables.every(Boolean)) { report.pendingThreads++; continue; }
          // Session-level checkpoints live on a per-session thread derived from the
          // account key; fall back to the legacy account thread while un-migrated.
          const active = (await query(lease, 'SELECT session_id FROM trip_chat.conversation_active WHERE thread_id = $1', [thread])).rows[0]?.session_id;
          checkpointThread = active ? createHash('sha256').update(`suixinfei-trip-conversation-session-v1:${thread}:${active}`).digest('hex') : thread;
          const size = Number((await query(lease, `WITH latest AS (SELECT * FROM trip_chat.checkpoints WHERE thread_id=$1 ORDER BY checkpoint_id DESC LIMIT 1)
            SELECT COALESCE(sum(octet_length(b.blob)),0) AS bytes FROM latest c
            JOIN LATERAL jsonb_each_text(c.checkpoint->'channel_versions') v ON true
            JOIN trip_chat.checkpoint_blobs b ON b.thread_id=c.thread_id AND b.checkpoint_ns=c.checkpoint_ns AND b.channel=v.key AND b.version=v.value`, [checkpointThread])).rows[0].bytes);
          if (!Number.isSafeInteger(size) || size > 4 * 1024 ** 2) { report.pendingThreads++; continue; }
          const tuple = await new PostgresSaver(pool, undefined, { schema: 'trip_chat' }).getTuple({ configurable: { thread_id: checkpointThread } });
          cached = tuple?.checkpoint.channel_values;
          if (cached?.pendingMemory != null || cached?.incoming != null || (cached?.turns !== undefined && !Array.isArray(cached.turns))) { report.pendingThreads++; continue; }
        }
        const client = await pool.connect();
        try {
          await query(client, options.dryRun ? 'BEGIN READ ONLY' : 'BEGIN');
          await query(client, "SET LOCAL lock_timeout='1s'; SET LOCAL statement_timeout='4s'");
          // Import only a bounded, header-backed legacy batch. Do not mark lazy migration
          // complete: later account access must still migrate fresh turns and saved plans.
          const legacyValues = [cutoff, HISTORY_TOMBSTONE_KIND, thread, options.maxTurns];
          const legacyBatch = `WITH legacy AS MATERIALIZED (SELECT l.* FROM (${legacySource}) l
            WHERE l.thread_id=$3 ORDER BY l.session_id,l.key::bigint LIMIT $4)`;
          if (hasStore && !options.dryRun) {
            await query(client, `${legacyBatch} INSERT INTO trip_chat.conversation_sessions(thread_id,session_id,value,created_at,updated_at)
              SELECT DISTINCT $3,h.key,h.value,h.created_at,h.updated_at FROM legacy l JOIN trip_chat.store h
              ON h.namespace_path='tripconversations:'||$3 AND h.key=l.session_id ON CONFLICT DO NOTHING`, legacyValues);
            await query(client, `${legacyBatch} INSERT INTO trip_chat.conversation_turns(thread_id,session_id,sequence,message_id,value,recorded_at)
              SELECT $3,l.session_id,l.key::bigint,l.value->'message'->>'id',l.value,l.created_at FROM legacy l ON CONFLICT DO NOTHING`, legacyValues);
          }
          if (cached && Array.isArray(cached.turns) && cached.turns.length) {
            const complete = (await query(client, `SELECT NOT EXISTS(SELECT 1 FROM jsonb_array_elements($3::jsonb) v
              WHERE NOT EXISTS(SELECT 1 FROM trip_chat.conversation_turns t WHERE t.thread_id=$1 AND t.session_id=$2
                AND t.message_id=v->'message'->>'id' AND t.value=v)) AS complete`,
            [thread, String(cached.traceSession), JSON.stringify(cached.turns)])).rows[0]?.complete;
            if (!complete) { await query(client, 'ROLLBACK'); report.pendingThreads++; continue; }
          }
          let backfilled = 0;
          if (!options.dryRun) backfilled = (await query(client, `WITH legacy AS MATERIALIZED (
            SELECT t.ctid,s.updated_at FROM trip_chat.conversation_turns t JOIN trip_chat.conversation_sessions s USING(thread_id,session_id)
            WHERE t.thread_id=$1 AND t.recorded_at IS NULL ORDER BY t.session_id,t.sequence LIMIT $2
          ) UPDATE trip_chat.conversation_turns t SET recorded_at=l.updated_at FROM legacy l WHERE t.ctid=l.ctid`, [thread, options.maxTurns])).rowCount ?? 0;
          const rows = (await query(client, `SELECT t.session_id,t.sequence,t.message_id,
            CASE WHEN octet_length(t.value->'message'->>'text')<=8192 THEN t.value->'message'->>'text' ELSE NULL END AS text
            FROM trip_chat.conversation_turns t JOIN trip_chat.conversation_sessions s USING(thread_id,session_id)
            WHERE t.thread_id=$1 AND COALESCE(t.recorded_at,s.updated_at)<$2 AND t.value->>'kind' IS DISTINCT FROM $3
            ORDER BY t.session_id,t.sequence LIMIT $4 ${options.dryRun ? '' : 'FOR UPDATE OF t'}`,
          [thread, cutoff, HISTORY_TOMBSTONE_KIND, options.maxTurns])).rows as ExpiringTurn[];
          if (rows.some(row => typeof row.text !== 'string' || typeof row.message_id !== 'string')) throw new Error('Unsupported legacy history');
          const expiredIds = new Set(rows.map(row => row.message_id));
          const sessions = [...new Set(rows.map(row => row.session_id))];
          const cachedTurns = cached?.turns as { message?: { id?: string } }[] | undefined;
          const anchor = cached?.summaryThrough as { messageId?: string } | undefined;
          const dropCheckpoint = sessions.includes(String(cached?.traceSession))
            && ((cachedTurns ?? []).some(turn => expiredIds.has(turn.message?.id ?? '')) || expiredIds.has(anchor?.messageId ?? ''));
          if (options.dryRun) {
            const legacyCount = hasStore && rows.length < options.maxTurns ? (await query(client,
              `${legacyBatch} SELECT count(*) AS n FROM (SELECT 1 FROM legacy LIMIT $5) bounded`, [...legacyValues, options.maxTurns - rows.length])).rows[0].n : 0;
            await query(client, 'ROLLBACK'); report.expiredTurns += rows.length + Number(legacyCount); continue;
          }
          await authorize();
          let legacyCopies = 0, streamPayloads = 0;
          const data = rows.map(row => ({ session_id: row.session_id, sequence: row.sequence, message_id: row.message_id, original_title: row.text.slice(0, 80),
            marker: { kind: HISTORY_TOMBSTONE_KIND, message: { id: row.message_id }, textDigest: createHash('sha256').update(row.text).digest('hex'), expiredAt: now.toISOString() } }));
          const cte = `WITH doomed AS MATERIALIZED (SELECT * FROM jsonb_to_recordset($2::jsonb)
            AS d(session_id text,sequence bigint,message_id text,original_title text,marker jsonb))`;
          const values = [thread, JSON.stringify(data)];
          if (rows.length && tables.store) legacyCopies = (await query(client, `${cte} UPDATE trip_chat.store l SET value=d.marker
            FROM doomed d,trip_chat.conversation_turns t WHERE t.thread_id=$1 AND t.session_id=d.session_id AND t.sequence=d.sequence
            AND l.value=t.value AND ((l.namespace_path='tripturns:'||$1||':'||d.session_id AND l.key=d.sequence::text)
              OR (l.namespace_path='tripmessages:'||$1||':'||d.session_id AND l.key=d.message_id))`, values)).rowCount ?? 0;
          if (rows.length && tables.streams) streamPayloads = (await query(client, `${cte} UPDATE trip_chat.stream_requests r SET events='[]'::jsonb,bytes=0
            FROM doomed d WHERE r.account=$1 AND r.session=d.session_id AND r.request=d.message_id AND r.expires<$3 AND jsonb_array_length(r.events)>0`,
          [...values, now.getTime()])).rowCount ?? 0;
          if (dropCheckpoint) for (const table of ['checkpoint_writes', 'checkpoint_blobs', 'checkpoints']) await query(client, `DELETE FROM trip_chat.${table} WHERE thread_id=$1`, [checkpointThread]);
          if (rows.length) {
            const changed = await query(client, `${cte} UPDATE trip_chat.conversation_turns t SET value=d.marker FROM doomed d
              WHERE t.thread_id=$1 AND t.session_id=d.session_id AND t.sequence=d.sequence AND t.message_id=d.message_id
              AND t.value->>'kind' IS DISTINCT FROM $3`, [...values, HISTORY_TOMBSTONE_KIND]);
            if (changed.rowCount !== rows.length) throw new Error('History candidate changed');
            await query(client, `${cte} UPDATE trip_chat.conversation_sessions s SET value=(CASE WHEN EXISTS(
              SELECT 1 FROM doomed d WHERE d.session_id=s.session_id AND d.message_id=s.value->'summaryThrough'->>'messageId'
            ) OR s.session_id=$5 THEN s.value-'summary'-'summaryThrough' ELSE s.value END) || (CASE WHEN EXISTS(
              SELECT 1 FROM doomed d WHERE d.session_id=s.session_id AND d.sequence=COALESCE((s.value->>'first')::bigint,1) AND s.value->>'title'=d.original_title
            ) THEN jsonb_build_object('title','历史会话（旧消息已清理）') ELSE '{}'::jsonb END) || jsonb_build_object('first',COALESCE((
              SELECT min(retained.sequence) FROM (
                SELECT t.sequence FROM trip_chat.conversation_turns t WHERE t.thread_id=$1 AND t.session_id=s.session_id
                  AND t.sequence>=COALESCE((s.value->>'first')::bigint,1) AND t.value->>'kind' IS DISTINCT FROM $3
                ${tables.store ? `UNION ALL SELECT l.key::bigint FROM trip_chat.store l WHERE l.namespace_path='tripturns:'||$1||':'||s.session_id
                  AND l.key ~ '^[1-9][0-9]{0,17}$' AND l.key::bigint>=COALESCE((s.value->>'first')::bigint,1)
                  AND l.value->>'kind' IS DISTINCT FROM $3 AND NOT EXISTS(SELECT 1 FROM trip_chat.conversation_turns t
                    WHERE t.thread_id=$1 AND t.session_id=s.session_id AND t.sequence=l.key::bigint)` : ''}
              ) retained
            ),(s.value->>'historyCount')::bigint+1)) WHERE s.thread_id=$1 AND s.session_id=ANY($4::text[])`,
            [...values, HISTORY_TOMBSTONE_KIND, sessions, dropCheckpoint ? String(cached?.traceSession) : null]);
          }
          signal?.throwIfAborted(); await client.query('COMMIT');
          report.expiredTurns += rows.length; report.backfilledTurns += backfilled; report.legacyCopies += legacyCopies;
          report.streamPayloads += streamPayloads; if (dropCheckpoint) report.checkpointThreads++;
        } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); }
      } catch (error) {
        if (authorizationError) throw authorizationError; signal?.throwIfAborted(); report.failedThreads++;
      } finally { await lease.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [thread]); }
    }
    return report;
  } finally { lease.release(true); }
}
