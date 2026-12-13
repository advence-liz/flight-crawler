import { ForbiddenException, Logger } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { Pool } from 'pg';
import { DatabaseBudgetService } from './database-budget.service';
import { pruneCheckpoints } from './checkpoint-pruning';

jest.mock('pg', () => ({ Pool: jest.fn() }));
jest.mock('./checkpoint-pruning', () => ({ pruneCheckpoints: jest.fn() }));
const former = process.env;
let query: jest.Mock;
let release: jest.Mock;
let end: jest.Mock;
beforeEach(() => {
  process.env = { NODE_ENV: 'test', DATABASE_BUDGET_ENABLED: 'true', CHECKPOINT_PRUNING_ENABLED: 'true', TRIP_CHAT_DATABASE_URL: 'postgres://fixture.invalid/private-value', FLIGHT_MCP_QUOTA_DATABASE_URL: 'postgres://fixture.invalid/private-value' };
  release = jest.fn(); end = jest.fn().mockResolvedValue(undefined);
  query = jest.fn(async (sql: string) => {
    if (sql.includes('pg_try_advisory')) return { rows: [{ locked: true }] };
    if (sql.includes('pg_database_size')) return { rows: [{ bytes: '123456' }] };
    if (sql.includes('pg_class')) return { rows: [{ schema: 'trip_chat', table: 'checkpoint_blobs', bytes: '45678' }] };
    if (sql.startsWith('SELECT sampled_at')) return { rows: [{ sampled_at: new Date(), bytes: '123456' }] };
    return { rows: [], rowCount: 0 };
  });
  jest.mocked(Pool).mockImplementation(() => Object.assign(new EventEmitter(), { connect: async () => ({ query, release }), end }) as unknown as Pool);
  jest.mocked(pruneCheckpoints).mockResolvedValue({ skipped: false, threads: 1, checkpoints: 10, blobs: 5, writes: 8 });
});
afterEach(() => { process.env = former; jest.clearAllMocks(); });

it('does not contact databases at construction and reports disabled mode without side effects', async () => {
  process.env.DATABASE_BUDGET_ENABLED = 'false';
  const service = new DatabaseBudgetService();
  expect(Pool).not.toHaveBeenCalled();
  expect(await service.status()).toMatchObject({ enabled: false, scope: 'database-not-neon-project', databases: [], platform: { compute: 'unavailable', egress: 'unavailable' } });
  expect(Pool).not.toHaveBeenCalled();
  await service.onModuleDestroy();
});

it('deduplicates roles, reports actual bytes and caches manual reads without pruning', async () => {
  const service = new DatabaseBudgetService();
  const first = await service.status();
  expect(first.databases).toEqual([expect.objectContaining({ id: 'database-1', roles: ['chat', 'usage'], status: 'ok', bytes: 123456, level: 'ok', tables: [{ schema: 'trip_chat', table: 'checkpoint_blobs', bytes: 45678 }] })]);
  expect(JSON.stringify(first)).not.toContain('private-value');
  await service.status();
  expect(Pool).toHaveBeenCalledTimes(1);
  expect(pruneCheckpoints).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
  expect(end).toHaveBeenCalledTimes(1);
  await service.onModuleDestroy();
});

it('reports database failures as unknown, not zero or healthy', async () => {
  query.mockRejectedValueOnce(new Error('private-provider-detail'));
  const service = new DatabaseBudgetService();
  const result = await service.status();
  expect(result.databases[0]).toMatchObject({ status: 'unavailable', level: 'unknown' });
  expect(result.databases[0].bytes).toBeUndefined();
  expect(JSON.stringify(result)).not.toMatch(/private-provider-detail|private-value/);
  await service.onModuleDestroy();
});

it('preserves a live authorization failure hidden by safe pruning error sanitization', async () => {
  const authorize = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new ForbiddenException('not admin'));
  jest.mocked(pruneCheckpoints).mockImplementationOnce(async (_pool, options) => {
    try { await options.authorize?.(); } catch { throw new Error('Checkpoint pruning failed'); }
    return { skipped: false, threads: 0, checkpoints: 0, blobs: 0, writes: 0 };
  });
  const service = new DatabaseBudgetService();
  await expect(service.cleanup(false, authorize)).rejects.toMatchObject({ status: 403 });
  await service.onModuleDestroy();
});

it('delays one production startup catch-up and cancels it when shutting down', async () => {
  jest.useFakeTimers();
  process.env.NODE_ENV = 'production';
  const service = new DatabaseBudgetService();
  const run = jest.spyOn(service, 'run').mockResolvedValue(undefined);
  try {
    service.onApplicationBootstrap();
    expect(Pool).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
    service.onApplicationBootstrap();
    await service.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
  } finally { run.mockRestore(); jest.useRealTimers(); }
});

it('shares concurrent measurements and rejects work after shutdown', async () => {
  const service = new DatabaseBudgetService();
  await Promise.all([service.status(), service.status()]);
  expect(Pool).toHaveBeenCalledTimes(1);
  await service.onModuleDestroy();
  await expect(service.status()).rejects.toMatchObject({ status: 503 });
  expect(Pool).toHaveBeenCalledTimes(1);
});

it('reports positive growth only with sufficient actual history and classifies pressure', async () => {
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string) => {
    if (sql.includes('pg_database_size')) return { rows: [{ bytes: String(700 * 1024 ** 2) }] };
    if (sql.startsWith('SELECT sampled_at')) return { rows: [{ sampled_at: new Date(Date.now() - 86400_000), bytes: String(699 * 1024 ** 2) }] };
    return original(sql);
  });
  const service = new DatabaseBudgetService();
  const sample = (await service.status()).databases[0];
  expect(sample.level).toBe('critical');
  expect(sample.growthBytesPerDay).toBeGreaterThan(0);
  expect(sample.daysToBudget).toBeGreaterThan(0);
  await service.onModuleDestroy();
});

it('rejects overlapping manual cleanup instead of queuing unbounded work', async () => {
  let finish!: () => void;
  jest.mocked(pruneCheckpoints).mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { skipped: false, threads: 0, checkpoints: 0, blobs: 0, writes: 0 };
  });
  const service = new DatabaseBudgetService();
  const first = service.cleanup(true);
  await new Promise(resolve => setImmediate(resolve));
  await expect(service.cleanup(true)).rejects.toMatchObject({ status: 409 });
  finish(); await first; await service.onModuleDestroy();
});

it('preserves diagnostics in manual and last cleanup reports and logs only safe per-target counts', async () => {
  const diagnostics = { candidateThreads: 3, inspectedThreads: 2, inspectedCheckpoints: 8,
    busyThreads: 1, malformedThreads: 1, unsupportedThreads: 0, oversizedThreads: 0, noEligibleThreads: 1, deferredThreads: 0 };
  const result = { skipped: false, threads: 0, checkpoints: 0, blobs: 0, writes: 0, diagnostics };
  jest.mocked(pruneCheckpoints).mockResolvedValueOnce(result);
  const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  const service = new DatabaseBudgetService();
  try {
    const report = await service.cleanup(true);
    expect(report.targets[0]).toMatchObject({ status: 'ok', diagnostics });
    expect((await service.status()).lastCleanup).toEqual(report);
    expect(log.mock.calls.some(([message]) => String(message).includes('candidateThreads=3') && String(message).includes('busyThreads=1'))).toBe(true);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-value|postgres:/);
  } finally { log.mockRestore(); await service.onModuleDestroy(); }
});

it('does not attach invented diagnostic zeros or log counts for a failed target', async () => {
  jest.mocked(pruneCheckpoints).mockRejectedValueOnce(new Error('private-provider-detail'));
  const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  const service = new DatabaseBudgetService();
  try {
    const report = await service.cleanup(false);
    expect(report.status).toBe('failed');
    expect(report.targets[0].status).toBe('unavailable');
    expect(report.targets[0]).not.toHaveProperty('diagnostics');
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/candidateThreads=0|inspectedThreads=0|private-provider-detail|private-value/);
  } finally { log.mockRestore(); await service.onModuleDestroy(); }
});

it('previews only chat checkpoints and passes live authorization into actual pruning', async () => {
  process.env.TRIP_AI_BUDGET_DATABASE_URL = 'postgres://fixture.invalid/budget-only';
  const service = new DatabaseBudgetService();
  const authorize = jest.fn().mockResolvedValue(undefined);
  const result = await service.cleanup(true, authorize);
  expect(result.dryRun).toBe(true);
  expect(pruneCheckpoints).toHaveBeenCalledTimes(1);
  expect(pruneCheckpoints).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ dryRun: true, keepLatest: 2, minAgeHours: 24, maxCheckpoints: 1000, authorize: expect.any(Function) }), expect.any(Date), expect.any(AbortSignal));
  expect(result.targets[0]).toMatchObject({ checkpoints: 10, status: 'ok' });
  await service.onModuleDestroy();
});
