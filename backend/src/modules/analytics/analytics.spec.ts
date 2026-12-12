import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { Pool } from 'pg';
import { AnalyticsService, analyticsRange } from './analytics.service';
import { AnalyticsController, PageviewDto } from './analytics.controller';
import type { Request } from 'express';

jest.mock('pg', () => ({ Pool: jest.fn() }));
const event = { eventId: '123e4567-e89b-42d3-a456-426614174000', visitorId: '123e4567-e89b-42d3-a456-426614174001', path: '/guide', referrer: 'example.com' };

describe('lightweight analytics', () => {
  const oldEnv = { ...process.env };
  const query = jest.fn();
  const release = jest.fn();
  const connect = jest.fn();
  let service: AnalyticsService;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ANALYTICS_ENABLED = 'true';
    process.env.NODE_ENV = 'production';
    process.env.SITE_AUTH_ORIGIN = 'https://flight.example.test';
    process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = 'postgresql://test';
    query.mockResolvedValue({ rows: [], rowCount: 1 });
    connect.mockResolvedValue({ query, release });
    (Pool as unknown as jest.Mock).mockImplementation(() => ({ query, connect, on: jest.fn(), end: jest.fn() }));
    service = new AnalyticsService();
  });
  afterEach(async () => { await service.onModuleDestroy(); process.env = { ...oldEnv }; });

  it('rejects invalid UUIDs, admin paths and query-string payloads', async () => {
    expect(await validate(plainToInstance(PageviewDto, event))).toHaveLength(0);
    for (const invalid of [{ ...event, visitorId: 'email@example.com' }, { ...event, path: '/user-management' }, { ...event, path: '/guide?email=private' }, { ...event, referrer: 'https://example.com/private?token=secret' }]) {
      expect((await validate(plainToInstance(PageviewDto, invalid))).length).toBeGreaterThan(0);
    }
  });

  it('disables writes by default and rejects other origins and DNT', async () => {
    const controller = new AnalyticsController(service);
    const req = (headers: Request['headers']) => ({ headers }) as Request;
    await expect(controller.pageview(event, req({ origin: 'https://evil.test' }))).rejects.toBeInstanceOf(ForbiddenException);
    expect(query).not.toHaveBeenCalled();
    await controller.pageview(event, req({ origin: process.env.SITE_AUTH_ORIGIN, dnt: '1' }));
    expect(query).not.toHaveBeenCalled();
    delete process.env.ANALYTICS_ENABLED;
    await service.record(event);
    expect(connect).not.toHaveBeenCalled();
    process.env.ANALYTICS_ENABLED = 'true';
    process.env.NODE_ENV = 'development';
    await service.record(event);
    expect(connect).not.toHaveBeenCalled();
  });

  it('uses a transaction, durable global/visitor rate limits and event-id deduplication', async () => {
    await service.record({ ...event, path: '/' });
    const sql = query.mock.calls.map(([text]) => text).join('\n');
    expect(sql).toContain('BEGIN');
    expect(sql).toContain('ON CONFLICT (event_id) DO NOTHING');
    expect(sql).toContain('analytics_rate_limits.calls <');
    expect(sql).toContain('COMMIT');
    const insert = query.mock.calls.find(([text]) => text.includes('INSERT INTO analytics_pageviews'));
    expect(insert?.[1]).toEqual([event.eventId, event.visitorId, '/destination', event.referrer]);
    expect(release).toHaveBeenCalled();
  });

  it('fails closed on rate limit, rolls back and releases connection', async () => {
    query.mockImplementation(async (sql: string) => ({ rows: [], rowCount: sql.includes('INSERT INTO analytics_rate_limits') ? 0 : 1 }));
    await expect(service.record(event)).rejects.toThrow('访问上报过于频繁');
    expect(query.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(true);
    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO analytics_pageviews'))).toBe(false);
    expect(release).toHaveBeenCalled();
  });

  it('bounds concurrency and times out pool queries', async () => {
    Reflect.set(service, 'pending', 4);
    await expect(service.record(event)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(connect).not.toHaveBeenCalled();
    Reflect.set(service, 'pending', 0);
    await service.record(event);
    expect(Pool).toHaveBeenCalledWith(expect.objectContaining({ max: 2, connectionTimeoutMillis: 2000, statement_timeout: 2000, query_timeout: 3000 }));
  });

  it('validates inclusive Shanghai dates and a rolling 90-day retention window', () => {
    const now = new Date('2026-12-12T16:30:00Z');
    expect(analyticsRange(undefined, undefined, now)).toEqual({ startDate: '2026-12-07', endDate: '2026-12-13' });
    expect(analyticsRange('2026-12-13', '2026-12-13', now)).toEqual({ startDate: '2026-12-13', endDate: '2026-12-13' });
    for (const [start, end] of [['2026-02-30','2026-12-12'],['2026-12-13','2026-12-12'],['2026-12-12','2026-12-14'],['2026-09-14','2026-12-13'],['oops','2026-12-12']]) {
      expect(() => analyticsRange(start, end, now)).toThrow(BadRequestException);
    }
  });

  it('queries period UV directly, includes zero days, bounds pages and never exposes visitor IDs', async () => {
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('AS pv, COUNT(DISTINCT visitor_id) AS uv') && !sql.includes('GROUP BY')) return { rows: [{ pv: '8', uv: '2' }] };
      if (sql.includes('generate_series')) return { rows: [{ date: '2026-12-12', pv: '0', uv: '0' }] };
      return { rows: [] };
    });
    const summary = await service.summary('2026-12-12', '2026-12-12');
    expect(summary).toMatchObject({ timezone: 'Asia/Shanghai', pv: 8, uv: 2, daily: [{ date: '2026-12-12', pv: 0, uv: 0 }] });
    expect(JSON.stringify(summary)).not.toContain('visitorId');
    const sql = query.mock.calls.map(([text]) => text).join('\n');
    expect(sql).toContain("AT TIME ZONE 'Asia/Shanghai'");
    expect(sql).toContain('LIMIT 50');
  });

  it('cleans up expired events and rate buckets idempotently', async () => {
    await service.cleanup();
    const sql = query.mock.calls.map(([text]) => text).join('\n');
    expect(sql).toContain('DELETE FROM analytics_pageviews');
    expect(sql).toContain("INTERVAL '89 days'");
    expect(sql).toContain('DELETE FROM analytics_rate_limits');
  });
});
