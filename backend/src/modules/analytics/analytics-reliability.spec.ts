import { EventEmitter } from 'node:events';
import { Pool } from 'pg';
import { AnalyticsService } from './analytics.service';

jest.mock('pg', () => ({ Pool: jest.fn() }));
const result = { rows: [{ pv: '8', uv: '2', daily: [{ date: '2026-12-13', pv: 8, uv: 2 }], pages: [], sources: [] }], rowCount: 1 };

describe('analytics storage reliability', () => {
  const oldEnv = { ...process.env };
  const clients: Array<EventEmitter & { query: jest.Mock; release: jest.Mock }> = [];
  const connect = jest.fn();
  let service: AnalyticsService;
  let query: jest.Mock;
  let warnings: jest.SpyInstance;
  beforeEach(() => {
    jest.clearAllMocks(); clients.length = 0;
    process.env.NODE_ENV = 'production'; process.env.ANALYTICS_ENABLED = 'true';
    process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = 'postgresql://fixture';
    query = jest.fn(async () => result);
    connect.mockImplementation(async () => {
      const client = Object.assign(new EventEmitter(), { query, release: jest.fn() });
      clients.push(client); return client;
    });
    (Pool as unknown as jest.Mock).mockImplementation(() => ({ connect, on: jest.fn(), end: jest.fn() }));
    service = new AnalyticsService();
    Reflect.set(service, 'ready', Promise.resolve());
    warnings = jest.spyOn(Reflect.get(service, 'logger'), 'warn').mockImplementation(() => {});
  });
  afterEach(async () => { jest.useRealTimers(); await service.onModuleDestroy(); process.env = { ...oldEnv }; });

  it('retries one transient readonly failure using a fresh connection', async () => {
    let attempts = 0;
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('analytics_pageviews') && ++attempts === 1) throw Object.assign(new Error('socket failed'), { code: 'ECONNRESET' });
      return result;
    });
    const summary = await service.summary('2026-12-13', '2026-12-13');
    expect(summary).toMatchObject({ pv: 8, uv: 2 });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(clients[0].release).toHaveBeenCalledWith(true);
    expect(clients[1].release).toHaveBeenCalledWith(false);
    expect(attempts).toBe(2);
  });

  it('does not retry writes or deterministic SQL errors, and discards failed clients', async () => {
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('analytics_pageviews')) throw Object.assign(new Error('sensitive query detail'), { code: '42601' });
      return result;
    });
    await expect(service.summary('2026-12-13', '2026-12-13')).rejects.toMatchObject({ response: { code: 'ANALYTICS_UNAVAILABLE' } });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(clients[0].release).toHaveBeenCalledWith(true);
    query.mockRejectedValue(Object.assign(new Error('socket failed'), { code: 'ECONNRESET' }));
    await expect(service.record({ eventId: '123e4567-e89b-42d3-a456-426614174000', visitorId: '123e4567-e89b-42d3-a456-426614174001', path: '/guide' })).rejects.toThrow();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warnings.mock.calls)).not.toContain('sensitive query detail');
    expect(JSON.stringify(warnings.mock.calls)).toContain('42601');
  });

  it('recovers a failed lazy initialization without caching its rejection', async () => {
    Reflect.set(service, 'ready', undefined);
    connect.mockRejectedValueOnce(Object.assign(new Error('socket failed'), { code: 'ECONNRESET' }));
    await expect(service.summary('2026-12-13', '2026-12-13')).resolves.toMatchObject({ pv: 8, uv: 2 });
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it('disposes a connection arriving after the operation deadline', async () => {
    jest.useFakeTimers();
    const late = Object.assign(new EventEmitter(), { query, release: jest.fn() });
    let resolveConnection!: (client: typeof late) => void;
    connect.mockImplementation(() => new Promise(resolve => { resolveConnection = resolve; }));
    let rejected = false;
    const request = service.summary('2026-12-13', '2026-12-13').catch(() => { rejected = true; });
    await jest.advanceTimersByTimeAsync(12001);
    expect(rejected).toBe(true);
    resolveConnection(late);
    await jest.advanceTimersByTimeAsync(1);
    await request;
    expect(late.release).toHaveBeenCalledWith(true);
    expect(query).not.toHaveBeenCalled();
  });

  it('bounds retries when storage remains unavailable', async () => {
    query.mockRejectedValue(Object.assign(new Error('socket failed'), { code: 'ECONNRESET' }));
    await expect(service.summary('2026-12-13', '2026-12-13')).rejects.toMatchObject({ response: { code: 'ANALYTICS_UNAVAILABLE' } });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(clients.every(client => client.release.mock.calls.length === 1 && client.release.mock.calls[0][0] === true)).toBe(true);
  });

  it('enforces a wall-clock deadline even if a driver operation never settles', async () => {
    jest.useFakeTimers();
    query.mockImplementation(async (sql: string) => sql.includes('analytics_pageviews') ? new Promise(() => {}) : result);
    let settled = false;
    const request = service.summary('2026-12-13', '2026-12-13').catch(() => { settled = true; });
    await jest.advanceTimersByTimeAsync(12001);
    expect(settled).toBe(true);
    if (settled) await request;
    expect(clients[0].release).toHaveBeenCalledWith(true);
    expect(Reflect.get(service, 'pending')).toBe(0);
  });

  it('handles a checked-out socket error without throwing an uncaught EventEmitter error', async () => {
    jest.useFakeTimers();
    query.mockImplementation(async (sql: string) => sql.includes('analytics_pageviews') ? new Promise(() => {}) : result);
    const request = service.summary('2026-12-13', '2026-12-13').catch(() => {});
    await jest.advanceTimersByTimeAsync(1);
    expect(() => clients[0].emit('error', Object.assign(new Error('socket failed'), { code: 'ECONNRESET' }))).not.toThrow();
    await jest.advanceTimersByTimeAsync(12001);
    await request;
    expect(clients[0].release).toHaveBeenCalledWith(true);
  });

  it('distinguishes disabled collection from a temporary storage outage', async () => {
    process.env.ANALYTICS_ENABLED = 'false';
    await expect(service.summary('2026-12-13', '2026-12-13')).rejects.toMatchObject({ response: { code: 'ANALYTICS_DISABLED' } });
    expect(connect).not.toHaveBeenCalled();
  });

  it('gets totals, zero days, pages and referrers in one aggregate query', async () => {
    const summary = await service.summary('2026-12-13', '2026-12-13');
    expect(summary).toMatchObject({ pv: 8, uv: 2, daily: result.rows[0].daily });
    const aggregates = query.mock.calls.filter(([sql]) => sql.includes('analytics_pageviews'));
    expect(aggregates).toHaveLength(1);
    expect(aggregates[0][0]).toContain('AS MATERIALIZED');
    expect(aggregates[0][1]).toEqual(['2026-12-13', '2026-12-13']);
  });
});
