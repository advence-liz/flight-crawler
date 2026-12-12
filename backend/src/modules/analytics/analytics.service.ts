import { BadRequestException, Injectable, Logger, OnModuleDestroy, ServiceUnavailableException, HttpException, HttpStatus } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Pool, PoolClient } from 'pg';

export const ANALYTICS_PATHS = ['/', '/destination', '/route-planner', '/flight-map', '/guide', '/account'];
export interface Pageview { eventId: string; visitorId: string; path: string; referrer?: string }
const SHANGHAI_DAY = `(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date`;
const RETENTION_START = `((${SHANGHAI_DAY} - INTERVAL '89 days') AT TIME ZONE 'Asia/Shanghai')`;
const DAY_MS = 86_400_000;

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
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
    const connectionString = process.env.FLIGHT_MCP_QUOTA_DATABASE_URL?.trim();
    if (!this.enabled() || !connectionString || this.pending >= 4) throw new ServiceUnavailableException('访问统计暂不可用');
    this.pending++;
    let client: PoolClient | undefined;
    try {
      if (!this.pool) {
        this.pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 2000, statement_timeout: 2000, query_timeout: 3000 });
        this.pool.on('error', () => this.logger.warn('Analytics storage idle connection failed'));
      }
      this.ready ??= this.initialize(this.pool).catch((error: unknown) => { this.ready = undefined; throw error; });
      await this.ready;
      client = await this.pool.connect();
      await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      // Limits apply server-side too, including time spent idle between statements.
      await client.query("SET LOCAL idle_in_transaction_session_timeout = '5000ms'");
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      if (error instanceof HttpException) throw error;
      this.logger.warn('Analytics storage operation failed');
      throw new ServiceUnavailableException('访问统计暂不可用');
    } finally { client?.release(); this.pending--; }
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
      const totals = await client.query(`SELECT COUNT(*) AS pv, COUNT(DISTINCT visitor_id) AS uv FROM analytics_pageviews WHERE ${where}`, params);
      const daily = await client.query(`WITH days AS (
          SELECT generate_series($1::date::timestamp, $2::date::timestamp, INTERVAL '1 day')::date AS day
        ), counts AS (
          SELECT (occurred_at AT TIME ZONE 'Asia/Shanghai')::date AS day, COUNT(*) AS pv, COUNT(DISTINCT visitor_id) AS uv
          FROM analytics_pageviews WHERE ${where} GROUP BY 1
        ) SELECT to_char(days.day, 'YYYY-MM-DD') AS date, COALESCE(pv, 0) AS pv, COALESCE(uv, 0) AS uv
        FROM days LEFT JOIN counts USING (day) ORDER BY days.day`, params);
      const pages = await client.query(`SELECT path, COUNT(*) AS pv, COUNT(DISTINCT visitor_id) AS uv
        FROM analytics_pageviews WHERE ${where} GROUP BY path ORDER BY pv DESC, path LIMIT 50`, params);
      const sources = await client.query(`SELECT referrer, COUNT(*) AS pv, COUNT(DISTINCT visitor_id) AS uv
        FROM analytics_pageviews WHERE ${where} GROUP BY referrer ORDER BY pv DESC, referrer LIMIT 50`, params);
      const counts = <T extends { pv: unknown; uv: unknown }>(row: T) => ({ ...row, pv: Number(row.pv), uv: Number(row.uv) });
      return { ...range, timezone: 'Asia/Shanghai', ...counts(totals.rows[0]),
        daily: daily.rows.map(counts), pages: pages.rows.map(counts), sources: sources.rows.map(counts) };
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
