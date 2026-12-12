import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool, PoolClient, QueryResultRow } from 'pg';
import { BUDGET_MODEL, dailyLimitNanoCny, MAX_ATTEMPT_NANO_CNY, TARIFF_VERSION, UsageQuote } from './trip-ai-pricing';

type Channel = 'chat' | 'interpret';
type Reservation = { id: string; startedAt: Date };
const BEIJING_DAY = "(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date";
type Operation = 'schema' | 'reserve' | 'settle' | 'mark-unknown' | 'summary' | 'set-limit' | 'question-cost' | 'costs';
export type QuestionSource = 'user' | 'regression';
export type QuestionScope = { questionId: string; messageId?: string; userId: string; source: QuestionSource };
export type QuestionCost = { estimatedNanoCny: number; accountedNanoCny: number; attempts: number; status: 'settled' | 'pending' | 'unknown' };
export type CostSummary = { questionCount: number; settledQuestionCount: number; unknownQuestionCount: number;
  pendingQuestionCount: number; totalEstimatedNanoCny: number; totalAccountedNanoCny: number; averageEstimatedNanoCny: number | null };
const QUESTION_TOTALS = `SELECT question_id, source, user_id, MIN(message_id) AS message_id, MIN(started_at) AS started_at, MIN(budget_day) AS question_day,
  SUM(COALESCE(estimated_nano_cny, 0)) AS estimated,
  SUM(CASE WHEN state = 'settled' THEN upper_nano_cny ELSE reserved_nano_cny END) AS accounted,
  COUNT(*)::int AS attempts,
  CASE WHEN BOOL_OR(state = 'unknown' OR (state = 'pending' AND started_at <= statement_timestamp() - INTERVAL '1 minute')) THEN 'unknown'
    WHEN BOOL_OR(state = 'pending') THEN 'pending' ELSE 'settled' END AS status
  FROM trip_ai_attempts WHERE question_id IS NOT NULL AND source IS NOT NULL AND user_id IS NOT NULL`;
const SUMMARY_COLUMNS = `COUNT(*)::int AS "questionCount",
  COUNT(*) FILTER (WHERE status = 'settled')::int AS "settledQuestionCount",
  COUNT(*) FILTER (WHERE status = 'unknown')::int AS "unknownQuestionCount",
  COUNT(*) FILTER (WHERE status = 'pending')::int AS "pendingQuestionCount",
  COALESCE(SUM(estimated), 0) AS "totalEstimatedNanoCny", COALESCE(SUM(accounted), 0) AS "totalAccountedNanoCny",
  ROUND(AVG(estimated) FILTER (WHERE status = 'settled')) AS "averageEstimatedNanoCny"`;
function integer(value: string | number): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new Error('Cost exceeds safe integer range');
  return result;
}
function summaryNumbers(row: CostSummary): CostSummary {
  return { questionCount: integer(row.questionCount), settledQuestionCount: integer(row.settledQuestionCount),
    unknownQuestionCount: integer(row.unknownQuestionCount), pendingQuestionCount: integer(row.pendingQuestionCount),
    totalEstimatedNanoCny: integer(row.totalEstimatedNanoCny), totalAccountedNanoCny: integer(row.totalAccountedNanoCny),
    averageEstimatedNanoCny: row.averageEstimatedNanoCny === null ? null : integer(row.averageEstimatedNanoCny) };
}

export class TripAiLedgerError extends Error {
  constructor(operation: Operation, phase: 'connect' | 'query' | 'config', error: unknown, elapsedMs: number) {
    const { code, message } = error instanceof Error ? error as NodeJS.ErrnoException : {};
    const category = phase === 'config' ? 'invalid_limit'
      : typeof code === 'string' && (/^[0-9A-Z]{5}$/.test(code)
      || /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_CERT_ALTNAME_INVALID)$/.test(code))
      ? code
      : typeof message === 'string' && /timeout/i.test(message) ? 'timeout' : 'other';
    // Never include the driver's message, stack, connection URI, or SQL values.
    super(`operation=${operation} phase=${phase} code=${category} elapsedMs=${elapsedMs}`);
  }
}

// Dedicated DB, independent of the flight SQLite snapshot. The schema lock
// serializes first startup across app instances. One implicit SQL transaction.
const SCHEMA = `
  SELECT pg_advisory_xact_lock(1050901, 1);
  CREATE TABLE IF NOT EXISTS trip_ai_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    limit_nano_cny bigint CHECK (limit_nano_cny BETWEEN 0 AND 9007199250000000 AND limit_nano_cny % 10000000 = 0)
  );
  INSERT INTO trip_ai_settings (singleton) VALUES (true) ON CONFLICT DO NOTHING;
  CREATE TABLE IF NOT EXISTS trip_ai_days (
    day date PRIMARY KEY,
    accounted_nano_cny bigint NOT NULL CHECK (accounted_nano_cny >= 0)
  );
  CREATE TABLE IF NOT EXISTS trip_ai_attempts (
    id uuid PRIMARY KEY,
    budget_day date NOT NULL REFERENCES trip_ai_days(day),
    started_at timestamptz NOT NULL,
    finished_at timestamptz,
    channel text NOT NULL CHECK (channel IN ('chat', 'interpret')),
    model text NOT NULL,
    tariff_version text NOT NULL,
    state text NOT NULL CHECK (state IN ('pending', 'unknown', 'settled')),
    reserved_nano_cny bigint NOT NULL CHECK (reserved_nano_cny > 0),
    upper_nano_cny bigint CHECK (upper_nano_cny BETWEEN 0 AND reserved_nano_cny),
    estimated_nano_cny bigint CHECK (estimated_nano_cny BETWEEN 0 AND upper_nano_cny),
    rate text,
    cache_hit_tokens integer,
    cache_miss_tokens integer,
    output_tokens integer,
    reasoning_tokens integer
  );
  ALTER TABLE trip_ai_attempts ADD COLUMN IF NOT EXISTS question_id text CHECK (question_id ~ '^[a-f0-9]{64}$');
  ALTER TABLE trip_ai_attempts ADD COLUMN IF NOT EXISTS source text CHECK (source IN ('user', 'regression'));
  ALTER TABLE trip_ai_attempts ADD COLUMN IF NOT EXISTS user_id text;
  ALTER TABLE trip_ai_attempts ADD COLUMN IF NOT EXISTS message_id text;
  CREATE INDEX IF NOT EXISTS trip_ai_attempts_question_idx ON trip_ai_attempts (question_id, user_id, source) WHERE question_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS trip_ai_attempts_day_idx ON trip_ai_attempts (budget_day);
`;

@Injectable()
export class TripAiLedger implements OnModuleDestroy {
  private pool?: Pool;
  private ready?: Promise<unknown>;

  async onModuleDestroy() {
    await this.pool?.end();
  }

  private async query<Row extends QueryResultRow = QueryResultRow>(pool: Pool, operation: Operation, sql: string,
    values?: unknown[]) {
    const start = performance.now();
    let phase: 'connect' | 'query' = 'connect';
    let client: PoolClient | undefined;
    let discard = false;
    try {
      client = await pool.connect();
      phase = 'query';
      return await client.query<Row>(sql, values);
    } catch (error) {
      discard = true;
      throw new TripAiLedgerError(operation, phase, error, Math.round(performance.now() - start));
    } finally {
      client?.release(discard);
    }
  }

  private async connect(connectionString: string) {
    // A cold managed Postgres connection may need more time than a SQL statement.
    this.pool ??= new Pool({ connectionString, max: 4, connectionTimeoutMillis: 12_000, statement_timeout: 3000,
      query_timeout: 4000, lock_timeout: 2500 });
    // Idle socket errors must not take down the unmetered flight routes.
    if (!this.pool.listenerCount('error')) this.pool.on('error', () => undefined);
    this.ready ??= this.query(this.pool, 'schema', SCHEMA).catch((err: unknown) => { this.ready = undefined; throw err; });
    await this.ready;
    return this.pool;
  }

  private configuredLimit(operation: 'reserve' | 'summary') {
    try {
      return dailyLimitNanoCny(process.env.TRIP_AI_DAILY_LIMIT_CNY);
    } catch (error) {
      throw new TripAiLedgerError(operation, 'config', error, 0);
    }
  }

  async reserve(connectionString: string, channel: Channel, scope?: QuestionScope): Promise<Reservation | null> {
    const limit = this.configuredLimit('reserve');
    const pool = await this.connect(connectionString);
    // The upsert rechecks the cap under a row lock; the attempt is inserted only
    // if the allocation succeeded. Both effects commit before the model call.
    const result = await this.query<Reservation>(pool, 'reserve', `
      WITH settings AS MATERIALIZED (
        SELECT COALESCE(limit_nano_cny, $2::bigint) AS cap FROM trip_ai_settings WHERE singleton FOR SHARE
      ), allocation AS (
        INSERT INTO trip_ai_days (day, accounted_nano_cny)
        SELECT ${BEIJING_DAY}, $1::bigint FROM settings WHERE $1::bigint <= cap
        ON CONFLICT (day) DO UPDATE
          SET accounted_nano_cny = trip_ai_days.accounted_nano_cny + EXCLUDED.accounted_nano_cny
          WHERE trip_ai_days.accounted_nano_cny + EXCLUDED.accounted_nano_cny <= (SELECT cap FROM settings)
        RETURNING day
      )
      INSERT INTO trip_ai_attempts (id, budget_day, started_at, channel, model, tariff_version, state, reserved_nano_cny, question_id, source, user_id, message_id)
      SELECT $3, day, statement_timestamp(), $4, $5, $6, 'pending', $1, $7,
        COALESCE((SELECT source FROM trip_ai_attempts WHERE question_id = $7 AND user_id = $9 ORDER BY started_at LIMIT 1), $8), $9, $10 FROM allocation
      RETURNING id, started_at AS "startedAt"
    `, [MAX_ATTEMPT_NANO_CNY, limit, randomUUID(), channel, BUDGET_MODEL, TARIFF_VERSION,
      scope?.questionId ?? null, scope?.source ?? null, scope?.userId ?? null, scope?.messageId ?? null]);
    return result.rows[0] ?? null;
  }

  async settle(connectionString: string, id: string, quote: UsageQuote) {
    const pool = await this.connect(connectionString);
    await this.query(pool, 'settle', `
      WITH receipt AS (
        UPDATE trip_ai_attempts
        SET state = 'settled', finished_at = statement_timestamp(), upper_nano_cny = $2,
          estimated_nano_cny = $3, cache_hit_tokens = $4, cache_miss_tokens = $5, output_tokens = $6,
          reasoning_tokens = $7, rate = $8
        WHERE id = $1 AND state = 'pending'
        RETURNING budget_day, reserved_nano_cny, upper_nano_cny
      )
      UPDATE trip_ai_days AS d SET accounted_nano_cny = d.accounted_nano_cny - r.reserved_nano_cny + r.upper_nano_cny
      FROM receipt AS r WHERE d.day = r.budget_day
    `, [id, quote.upperNanoCny, quote.estimatedNanoCny, quote.cacheHitTokens, quote.cacheMissTokens,
      quote.outputTokens, quote.reasoningTokens, quote.rate]);
  }

  async markUnknown(connectionString: string, id: string) {
    const pool = await this.connect(connectionString);
    await this.query(pool, 'mark-unknown', `UPDATE trip_ai_attempts SET state = 'unknown', finished_at = statement_timestamp()
      WHERE id = $1 AND state = 'pending'`, [id]);
  }

  async setDailyLimit(connectionString: string, limitNanoCny: number) {
    const pool = await this.connect(connectionString);
    await this.query(pool, 'set-limit', `INSERT INTO trip_ai_settings (singleton, limit_nano_cny) VALUES (true, $1)
      ON CONFLICT (singleton) DO UPDATE SET limit_nano_cny = EXCLUDED.limit_nano_cny`, [limitNanoCny]);
  }

  async questionCost(connectionString: string, scope: QuestionScope): Promise<QuestionCost | undefined> {
    const pool = await this.connect(connectionString);
    const { rows: [row] } = await this.query<{ estimated: string; accounted: string; attempts: number; status: QuestionCost['status'] }>(pool, 'question-cost', `
      ${QUESTION_TOTALS} AND question_id = $1 AND user_id = $2 GROUP BY question_id, source, user_id
    `, [scope.questionId, scope.userId]);
    return row ? { estimatedNanoCny: integer(row.estimated), accountedNanoCny: integer(row.accounted),
      attempts: row.attempts, status: row.status } : undefined;
  }

  async costs(connectionString: string) {
    const pool = await this.connect(connectionString);
    const started = performance.now();
    let client: PoolClient | undefined;
    let phase: 'connect' | 'query' = 'connect';
    let discard = false;
    try {
      client = await pool.connect(); phase = 'query';
      // All totals and detail rows use one read-only snapshot, even while requests settle.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const day = "(transaction_timestamp() AT TIME ZONE 'Asia/Shanghai')::date";
      const cte = `WITH questions AS (${QUESTION_TOTALS}
        AND budget_day BETWEEN ${day} - 6 AND ${day}
        GROUP BY question_id, source, user_id), recent AS (SELECT * FROM questions)`;
      const { rows } = await client.query<CostSummary & { source: QuestionSource; userId: string | null;
        startDate: string; endDate: string; historicalUnmappedAttemptCount: number }>(`
        ${cte}, totals AS (
          SELECT source, NULL::text AS user_id, ${SUMMARY_COLUMNS} FROM recent GROUP BY source
          UNION ALL SELECT source, user_id, ${SUMMARY_COLUMNS} FROM recent WHERE source = 'user' GROUP BY source, user_id
        ) SELECT totals.*, user_id AS "userId", (${day} - 6)::text AS "startDate", ${day}::text AS "endDate",
          (SELECT COUNT(*)::int FROM trip_ai_attempts WHERE (question_id IS NULL OR source IS NULL OR user_id IS NULL)
            AND budget_day BETWEEN ${day} - 6 AND ${day}) AS "historicalUnmappedAttemptCount"
        FROM (SELECT 1) seed LEFT JOIN totals ON true
      `);
      const empty: CostSummary = { questionCount: 0, settledQuestionCount: 0, unknownQuestionCount: 0,
        pendingQuestionCount: 0, totalEstimatedNanoCny: 0, totalAccountedNanoCny: 0, averageEstimatedNanoCny: null };
      const total = (source: QuestionSource) => {
        const row = rows.find(row => row.source === source && row.userId === null);
        return row ? summaryNumbers(row) : { ...empty };
      };
      const { rows: questions } = await client.query<{ questionId: string; messageId: string | null; userId: string;
        source: QuestionSource; startedAt: Date; estimated: string; accounted: string; attempts: number; status: QuestionCost['status'] }>(`
        ${cte} SELECT question_id AS "questionId", message_id AS "messageId", user_id AS "userId", source,
          started_at AS "startedAt", estimated, accounted, attempts, status FROM recent ORDER BY started_at DESC, question_id LIMIT 201
      `);
      const { rows: [overall] } = await client.query<{ attempts: number; estimated: string; accounted: string }>(`
        SELECT COUNT(*)::int AS attempts, COALESCE(SUM(estimated_nano_cny), 0) AS estimated,
          COALESCE(SUM(CASE WHEN state = 'settled' THEN upper_nano_cny ELSE reserved_nano_cny END), 0) AS accounted
        FROM trip_ai_attempts WHERE budget_day BETWEEN ${day} - 6 AND ${day}
      `);
      const result = { days: 7, timezone: 'Asia/Shanghai', startDate: rows[0].startDate, endDate: rows[0].endDate,
        overall: { attempts: overall.attempts, totalEstimatedNanoCny: integer(overall.estimated), totalAccountedNanoCny: integer(overall.accounted) },
        user: total('user'), regression: total('regression'),
        questions: questions.slice(0, 200).map(row => ({ questionId: row.questionId, messageId: row.messageId, userId: row.userId,
          source: row.source, startedAt: row.startedAt.toISOString(), cost: { estimatedNanoCny: integer(row.estimated),
            accountedNanoCny: integer(row.accounted), attempts: row.attempts, status: row.status } })),
        questionDetailsTruncated: questions.length > 200,
        historicalUnmappedAttemptCount: rows[0].historicalUnmappedAttemptCount,
        users: rows.filter(row => row.source === 'user' && row.userId !== null).map(row => ({ userId: row.userId!, ...summaryNumbers(row) })) };
      await client.query('COMMIT');
      return result;
    } catch (error) {
      discard = true;
      await client?.query('ROLLBACK').catch(() => {});
      throw new TripAiLedgerError('costs', phase, error, Math.round(performance.now() - started));
    } finally { client?.release(discard); }
  }

  async summary(connectionString: string) {
    const limitNanoCny = this.configuredLimit('summary');
    const pool = await this.connect(connectionString);
    const { rows: [row] } = await this.query<{
      date: string; cap: string; accounted: string; estimated: string; pending: number; unknown: number; settled: number;
    }>(pool, 'summary', `
      SELECT ${BEIJING_DAY}::text AS date,
        COALESCE((SELECT limit_nano_cny FROM trip_ai_settings WHERE singleton), $1::bigint) AS cap,
        COALESCE((SELECT accounted_nano_cny FROM trip_ai_days WHERE day = ${BEIJING_DAY}), 0) AS accounted,
        COALESCE(SUM(estimated_nano_cny), 0) AS estimated,
        COUNT(*) FILTER (WHERE state = 'pending' AND started_at > statement_timestamp() - INTERVAL '1 minute')::int AS pending,
        COUNT(*) FILTER (WHERE state = 'unknown' OR
          (state = 'pending' AND started_at <= statement_timestamp() - INTERVAL '1 minute'))::int AS unknown,
        COUNT(*) FILTER (WHERE state = 'settled')::int AS settled
      FROM trip_ai_attempts WHERE budget_day = ${BEIJING_DAY}
    `, [limitNanoCny]);
    return { date: row.date, limitNanoCny: Number(row.cap), accountedNanoCny: Number(row.accounted),
      estimatedNanoCny: Number(row.estimated), pendingAttempts: row.pending, unknownAttempts: row.unknown, settledAttempts: row.settled };
  }
}
