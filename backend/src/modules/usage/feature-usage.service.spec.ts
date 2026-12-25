import { Pool } from 'pg';
import { FeatureUsageService, USAGE_DIMENSIONS } from './feature-usage.service';

jest.mock('pg', () => ({ Pool: jest.fn() }));

const ORIGINAL_URL = process.env.FLIGHT_MCP_QUOTA_DATABASE_URL;

function makePool(queryImpl = jest.fn().mockResolvedValue({ rows: [] })) {
  const pool = { query: queryImpl, on: jest.fn(), end: jest.fn().mockResolvedValue(undefined) };
  (Pool as unknown as jest.Mock).mockReturnValue(pool);
  return pool;
}

describe('FeatureUsageService', () => {
  beforeEach(() => {
    (Pool as unknown as jest.Mock).mockReset();
    process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = 'postgres://example';
  });
  afterEach(() => {
    if (ORIGINAL_URL === undefined) delete process.env.FLIGHT_MCP_QUOTA_DATABASE_URL;
    else process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = ORIGINAL_URL;
    jest.restoreAllMocks();
  });

  it('exposes exactly the four supported dimensions', () => {
    expect([...USAGE_DIMENSIONS].sort()).toEqual(['ai_chat', 'city_search', 'mcp', 'route_plan']);
  });

  it('records a bounded dimension+key with an atomic increment upsert', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    makePool(query);
    const service = new FeatureUsageService();
    await service.record('city_search', '北京');
    // First query creates the table (ensureReady), second is the upsert.
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[1];
    expect(sql).toContain('ON CONFLICT (dimension, key)');
    expect(params).toEqual(['city_search', '北京']);
  });

  it('truncates the key to 64 characters to bound storage cardinality', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    makePool(query);
    const service = new FeatureUsageService();
    await service.record('city_search', 'x'.repeat(100));
    expect(query.mock.calls[1][1][1]).toHaveLength(64);
  });

  it('ignores unknown dimensions and empty keys without touching the database', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    makePool(query);
    const service = new FeatureUsageService();
    await service.record('bogus', 'x');
    await service.record('city_search', undefined);
    await service.record('city_search', '');
    expect(query).not.toHaveBeenCalled();
  });

  it('is best-effort: no connection string means a silent no-op', async () => {
    delete process.env.FLIGHT_MCP_QUOTA_DATABASE_URL;
    makePool();
    const service = new FeatureUsageService();
    await expect(service.record('city_search', '北京')).resolves.toBeUndefined();
  });

  it('is best-effort: storage failures never reject the caller', async () => {
    const query = jest.fn().mockRejectedValue(new Error('connection refused'));
    makePool(query);
    const service = new FeatureUsageService();
    await expect(service.record('city_search', '北京')).resolves.toBeUndefined();
  });

  it('returns a mapped, dimension-ordered summary', async () => {
    const query = jest.fn()
      .mockResolvedValueOnce({ rows: [] }) // CREATE TABLE
      .mockResolvedValueOnce({ rows: [
        { dimension: 'city_search', key: '北京', count: '12', lastSeenAt: '2026-12-25T00:00:00Z' },
        { dimension: 'city_search', key: '上海', count: '7', lastSeenAt: '2026-12-24T00:00:00Z' },
      ] });
    makePool(query);
    const service = new FeatureUsageService();
    const rows = await service.summary();
    expect(rows).toEqual([
      { dimension: 'city_search', key: '北京', count: 12, lastSeenAt: '2026-12-25T00:00:00Z' },
      { dimension: 'city_search', key: '上海', count: 7, lastSeenAt: '2026-12-24T00:00:00Z' },
    ]);
  });
});
