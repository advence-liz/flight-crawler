import { BadRequestException, Injectable, Logger, OnModuleDestroy, ServiceUnavailableException, HttpException, HttpStatus } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Pool, PoolClient } from 'pg';

export const ANALYTICS_PATHS = ['/', '/destination', '/route-planner', '/flight-map', '/guide', '/account'];
export interface Pageview { eventId: string; visitorId: string; path: string; referrer?: string }
const SHANGHAI_DAY = `(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date`;
const RETENTION_START = `((${SHANGHAI_DAY} - INTERVAL '89 days') AT TIME ZONE 'Asia/Shanghai')`;
const DAY_MS = 86_400_000;
const OPERATION_TIMEOUT_MS = 12000;
const unavailable = () => new ServiceUnavailableException({ statusCode: 503, code: 'ANALYTICS_UNAVAILABLE', message: '访问统计暂时不可用，请稍后重试' });
const timeoutError = () => Object.assign(new Error('Analytics operation deadline exceeded'), { code: 'ETIMEDOUT' });
function storageCode(error: unknown): string {
  const failure = error as { code?: unknown; message?: unknown };
  if (typeof failure?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(failure.code)) return failure.code;
  if (typeof failure?.message === 'string' && /Query read timeout|timeout exceeded when trying to connect|Connection terminated unexpectedly|Connection terminated due to connection timeout/.test(failure.message)) return 'ETIMEDOUT';
  return 'UNKNOWN';
}
const isTransient = (error: unknown) => /^(?:08[A-Z0-9]{3}|57P0[123]|57014|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE)$/.test(storageCode(error));

export function analyticsRange(start?: string, end?: string, now = new Date()) {
  const today = new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
  const day = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new BadRequestException('日期格式应为 YYYY-MM-DD');
    const parsed = Date.parse(`${value}T00:00:00Z`);
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) throw new BadRequestException('日期无效');
    return parsed;
  };
  const startDate = start ?? new Date(day(today) - 6 * DAY_MS).toISOString().slice(0, 10);
  const endDate = end ?? today;
  const from = day(startDate), to = day(endDate), current = day(today);
  if (from > to || to > current || from < current - 89 * DAY_MS) throw new BadRequestException('请选择最近 90 天内的有效日期范围');
  return { startDate, endDate };
}

@Injectable()
export class AnalyticsService implements OnModuleDestroy {
  private pool?: Pool;
  private ready?: Promise<void>;
  private pending = 0;
  private readonly logger = new Logger(AnalyticsService.name);

  enabled() { return process.env.ANALYTICS_ENABLED === 'true' && process.env.NODE_ENV === 'production'; }

  private async initialize(pool: Pool) {
    const client = await pool.connect();
    const onError = () => {}; // A checked-out client must never emit an unhandled socket error.
    client.on?.('error', onError);
    let complete = false;
    try {
      await client.query(`BEGIN;
        SELECT pg_advisory_xact_lock(1050902, 1);
        CREATE TABLE IF NOT EXISTS analytics_pageviews (
          event_id uuid PRIMARY KEY, visitor_id uuid NOT NULL, path varchar(32) NOT NULL,
          referrer varchar(253) NOT NULL DEFAULT '', occurred_at timestamptz NOT NULL DEFAULT statement_timestamp()
        );
        CREATE INDEX IF NOT EXISTS analytics_pageviews_time ON analytics_pageviews (occurred_at);
        CREATE TABLE IF NOT EXISTS analytics_rate_limits (
          scope varchar(40) NOT NULL, bucket timestamptz NOT NULL, calls integer NOT NULL,
          PRIMARY KEY (scope, bucket)
        );
        COMMIT;`);
      complete = true;
    } finally {
      client.release(!complete);
      client.removeListener?.('error', onError);
    }
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
    if (!this.enabled()) throw new ServiceUnavailableException({ statusCode: 503, code: 'ANALYTICS_DISABLED', message: '访问统计未启用' });
    const connectionString = process.env.FLIGHT_MCP_QUOTA_DATABASE_URL?.trim();
    if (!connectionString || this.pending >= 4) throw unavailable();
    this.pending++;
    const deadline = Date.now() + OPERATION_TIMEOUT_MS;
    try {
      if (!this.pool) {
        this.pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 8000, statement_timeout: 2000, query_timeout: 3000 });
        this.pool.on('error', error => this.logger.warn(`Analytics storage failure phase=idle code=${storageCode(error)}`));
      }
      for (let attempt = 0; attempt < (readOnly ? 2 : 1); attempt++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw unavailable();
        let client: PoolClient | undefined;
        let released = false;
        let expired = false;
        let complete = false;
        let phase = 'initialize';
        const release = (destroy: boolean) => { if (client && !released) { released = true; client.release(destroy); } };
        let rejectFailure!: (error: unknown) => void;
        const failure = new Promise<never>((_, reject) => { rejectFailure = reject; });
        const onError = (error: Error) => rejectFailure(error);
        const timer = setTimeout(() => { expired = true; release(true); rejectFailure(timeoutError()); }, remaining);
        try {
          const operation = (async () => {
            this.ready ??= this.initialize(this.pool!).catch((error: unknown) => { this.ready = undefined; throw error; });
            await this.ready;
            if (expired) throw timeoutError();
            phase = 'connect';
            client = await this.pool!.connect();
            client.on?.('error', onError);
            if (expired) { release(true); throw timeoutError(); }
            phase = 'begin';
            await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
            await client.query("SET LOCAL idle_in_transaction_session_timeout = '5000ms'");
            phase = 'work';
            let result: T;
            try { result = await work(client); }
            catch (error) {
              // Business rejection has a healthy connection; other failures discard it without another RPC.
              if (error instanceof HttpException) await client.query('ROLLBACK').catch(() => {});
              throw error;
            }
            phase = 'commit';
            await client.query('COMMIT');
            return result;
          })();
          const result = await Promise.race([operation, failure]);
          complete = true;
          return result;
        } catch (error) {
          if (error instanceof HttpException) throw error;
          this.logger.warn(`Analytics storage failure phase=${phase} code=${storageCode(error)} attempt=${attempt + 1}`);
          if (!readOnly || attempt === 1 || !isTransient(error) || Date.now() >= deadline) throw unavailable();
        } finally {
          clearTimeout(timer);
          release(!complete);
          client?.removeListener?.('error', onError);
        }
      }
      throw unavailable();
    } finally { this.pending--; }
  }

  async record(event: Pageview) {
    if (!this.enabled()) return;
    await this.transaction(async client => {
      // Shared database counters bound storage growth even across pods or rotating visitor IDs.
      for (const [scope, bucket, limit] of [
        ['global-minute', 'minute', 600], ['global-day', 'day', 20000], [event.visitorId, 'minute', 30],
      ] as const) {
        const result = await client.query(`INSERT INTO analytics_rate_limits (scope, bucket, calls)
          VALUES ($1, date_trunc($2, statement_timestamp(), 'Asia/Shanghai'), 1)
          ON CONFLICT (scope, bucket) DO UPDATE SET calls = analytics_rate_limits.calls + 1
          WHERE analytics_rate_limits.calls < $3 RETURNING calls`, [scope, bucket, limit]);
        if (!result.rowCount) throw new HttpException('访问上报过于频繁', HttpStatus.TOO_MANY_REQUESTS);
      }
      await client.query(`INSERT INTO analytics_pageviews (event_id, visitor_id, path, referrer)
        VALUES ($1, $2, $3, $4) ON CONFLICT (event_id) DO NOTHING`,
      [event.eventId, event.visitorId, event.path === '/' ? '/destination' : event.path, (event.referrer ?? '').toLowerCase()]);
    });
  }

  async summary(start?: string, end?: string) {
    const range = analyticsRange(start, end);
    return this.transaction(async client => {
      const params = [range.startDate, range.endDate];
      const where = `occurred_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai')
        AND occurred_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')`;
      // One materialized range and one RPC: avoid four scans/round trips during intermittent storage latency.
      const { rows } = await client.query(`WITH filtered AS MATERIALIZED (
          SELECT visitor_id, path, referrer, occurred_at FROM analytics_pageviews WHERE ${where}
        ), days AS (
          SELECT generate_series($1::date::timestamp, $2::date::timestamp, INTERVAL '1 day')::date AS day
        ), daily_counts AS (
          SELECT (occurred_at AT TIME ZONE 'Asia/Shanghai')::date AS day,
            COUNT(*)::integer AS pv, COUNT(DISTINCT visitor_id)::integer AS uv FROM filtered GROUP BY 1
        ), daily AS (
          SELECT to_char(days.day, 'YYYY-MM-DD') AS date, COALESCE(pv, 0) AS pv, COALESCE(uv, 0) AS uv
          FROM days LEFT JOIN daily_counts USING (day)
        ), pages AS (
          SELECT path, COUNT(*)::integer AS pv, COUNT(DISTINCT visitor_id)::integer AS uv
          FROM filtered GROUP BY path ORDER BY pv DESC, path LIMIT 50
        ), sources AS (
          SELECT referrer, COUNT(*)::integer AS pv, COUNT(DISTINCT visitor_id)::integer AS uv
          FROM filtered GROUP BY referrer ORDER BY pv DESC, referrer LIMIT 50
        ) SELECT COUNT(*)::integer AS pv, COUNT(DISTINCT visitor_id)::integer AS uv,
          (SELECT COALESCE(json_agg(daily ORDER BY date), '[]'::json) FROM daily) AS daily,
          (SELECT COALESCE(json_agg(pages ORDER BY pv DESC, path), '[]'::json) FROM pages) AS pages,
          (SELECT COALESCE(json_agg(sources ORDER BY pv DESC, referrer), '[]'::json) FROM sources) AS sources
        FROM filtered`, params);
      const row = rows[0];
      return { ...range, timezone: 'Asia/Shanghai', pv: Number(row.pv), uv: Number(row.uv),
        daily: row.daily, pages: row.pages, sources: row.sources };
    }, true);
  }

  @Cron('0 15 * * * *', { timeZone: 'Asia/Shanghai' })
  async cleanup() {
    if (!this.enabled()) return;
    try {
      await this.transaction(async client => {
        const { rows } = await client.query('SELECT pg_try_advisory_xact_lock(1050902, 2) AS locked');
        if (rows[0]?.locked === false) return;
        // Bounded batches prevent a large backlog monopolizing the database.
        await client.query(`DELETE FROM analytics_pageviews WHERE event_id IN (
          SELECT event_id FROM analytics_pageviews WHERE occurred_at < ${RETENTION_START}
          ORDER BY occurred_at LIMIT 10000 FOR UPDATE SKIP LOCKED
        )`);
        await client.query(`DELETE FROM analytics_rate_limits WHERE (scope, bucket) IN (
          SELECT scope, bucket FROM analytics_rate_limits WHERE bucket < statement_timestamp() - INTERVAL '2 days'
          LIMIT 10000 FOR UPDATE SKIP LOCKED
        )`);
      });
    } catch { /* Best effort; next scheduled pass resumes cleanup. */ }
  }

  async onModuleDestroy() { await this.pool?.end(); }
}
