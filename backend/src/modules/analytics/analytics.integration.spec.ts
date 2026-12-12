import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { AnalyticsService } from './analytics.service';

// Execute the production SQL against an isolated embedded PostgreSQL, never Neon.
jest.mock('pg', () => ({ Pool: jest.fn() }));

describe('analytics PostgreSQL integration', () => {
  let db: PGlite;
  let service: AnalyticsService;
  const oldEnv = { ...process.env };
  const visitor = randomUUID();
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  beforeAll(async () => {
    process.env.NODE_ENV = 'production';
    process.env.ANALYTICS_ENABLED = 'true';
    process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = 'postgresql://isolated-test';
    db = new PGlite();
    const query = async (sql: string, params?: unknown[]) => {
      if (sql.includes('CREATE TABLE')) { await db.exec(sql); return { rows: [], rowCount: 0 }; }
      const result = await db.query(sql, params);
      return { ...result, rowCount: result.affectedRows ?? result.rows.length };
    };
    service = new AnalyticsService();
    Reflect.set(service, 'pool', { connect: async () => ({ query, release: () => {} }), end: async () => {} });
    // Triggers actual schema setup and first event.
    await service.record({ eventId: randomUUID(), visitorId: visitor, path: '/guide' });
  }, 30000);
  beforeEach(async () => { await db.exec('TRUNCATE analytics_pageviews, analytics_rate_limits'); });
  afterAll(async () => { await db?.close(); process.env = { ...oldEnv }; });

  it('counts one PV for retries and two PV/one UV for separate visits', async () => {
    const event = { eventId: randomUUID(), visitorId: visitor, path: '/' };
    await service.record(event);
    await service.record(event);
    await service.record({ ...event, eventId: randomUUID() });
    const summary = await service.summary(today, today);
    expect(summary.pv).toBe(2);
    expect(summary.uv).toBe(1);
    expect(summary.pages).toEqual([{ path: '/destination', pv: 2, uv: 1 }]);
    expect(summary.sources).toEqual([{ referrer: '', pv: 2, uv: 1 }]);
  });

  it('deduplicates period UV across Shanghai dates without adding daily UV', async () => {
    for (const date of [yesterday, today]) {
      await db.query(`INSERT INTO analytics_pageviews (event_id, visitor_id, path, occurred_at)
        VALUES ($1, $2, '/guide', $3::date::timestamp AT TIME ZONE 'Asia/Shanghai')`, [randomUUID(), visitor, date]);
    }
    const summary = await service.summary(yesterday, today);
    expect(summary.pv).toBe(2);
    expect(summary.uv).toBe(1);
    expect(summary.daily).toEqual([{ date: yesterday, pv: 1, uv: 1 }, { date: today, pv: 1, uv: 1 }]);
    const empty = await service.summary(new Date(Date.parse(`${today}T00:00:00Z`) - 2 * 86_400_000).toISOString().slice(0, 10), yesterday);
    expect(empty.daily[0]).toMatchObject({ pv: 0, uv: 0 });
  });

  it('rolls back all counters when a visitor limit rejects the next visit', async () => {
    await db.query(`INSERT INTO analytics_rate_limits (scope, bucket, calls)
      VALUES ($1, date_trunc('minute', statement_timestamp()), 30)`, [visitor]);
    await expect(service.record({ eventId: randomUUID(), visitorId: visitor, path: '/guide' })).rejects.toThrow('访问上报过于频繁');
    expect((await db.query('SELECT * FROM analytics_pageviews')).rows).toHaveLength(0);
    expect((await db.query("SELECT * FROM analytics_rate_limits WHERE scope LIKE 'global-%'")).rows).toHaveLength(0);
  });

  it('uses Shanghai midnight for the daily bucket regardless of database timezone', async () => {
    await db.exec("SET TIME ZONE 'UTC'");
    await service.record({ eventId: randomUUID(), visitorId: visitor, path: '/guide' });
    const result = await db.query(`SELECT calls FROM analytics_rate_limits
      WHERE scope = 'global-day' AND bucket = date_trunc('day', statement_timestamp(), 'Asia/Shanghai')`);
    expect(result.rows).toEqual([{ calls: 1 }]);
  });

  it('enforces shared daily storage cap even when visitor IDs rotate', async () => {
    await db.exec(`INSERT INTO analytics_rate_limits (scope, bucket, calls)
      VALUES ('global-day', date_trunc('day', statement_timestamp(), 'Asia/Shanghai'), 20000)`);
    await expect(service.record({ eventId: randomUUID(), visitorId: randomUUID(), path: '/guide' })).rejects.toThrow('访问上报过于频繁');
    expect((await db.query('SELECT * FROM analytics_pageviews')).rows).toHaveLength(0);
  });

  it('retains exactly the current Shanghai day and previous 89 days', async () => {
    await db.query(`INSERT INTO analytics_pageviews (event_id, visitor_id, path, occurred_at) VALUES
      ($1, $3, '/guide', ((statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date - INTERVAL '89 days') AT TIME ZONE 'Asia/Shanghai'),
      ($2, $3, '/guide', ((statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date - INTERVAL '90 days') AT TIME ZONE 'Asia/Shanghai')`,
    [randomUUID(), randomUUID(), visitor]);
    await db.exec(`INSERT INTO analytics_rate_limits (scope, bucket, calls) VALUES ('old', now() - INTERVAL '3 days', 1)`);
    await service.cleanup();
    await service.cleanup();
    expect((await db.query('SELECT * FROM analytics_pageviews')).rows).toHaveLength(1);
    expect((await db.query('SELECT * FROM analytics_rate_limits')).rows).toHaveLength(0);
  });
});
