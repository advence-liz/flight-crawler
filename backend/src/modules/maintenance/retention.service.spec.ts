import { Logger } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';
import { Pool } from 'pg';
import { RetentionService } from './retention.service';
import { sweepSqlite } from './retention.sqlite';
import { sweepPostgres } from './retention.postgres';

jest.mock('pg', () => ({ Pool: jest.fn() }));
jest.mock('./retention.sqlite', () => ({ sweepSqlite: jest.fn() }));
jest.mock('./retention.postgres', () => ({ sweepPostgres: jest.fn() }));
const sqlite = jest.mocked(sweepSqlite);
const postgres = jest.mocked(sweepPostgres);
const environment = process.env;
const dataSource = { options: { type: 'sqlite', database: ':memory:' } } as DataSource;

beforeEach(() => {
  process.env = { NODE_ENV: 'test' };
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  jest.mocked(Pool).mockImplementation(() => Object.assign(new EventEmitter(), {
    end: jest.fn().mockResolvedValue(undefined),
  }) as unknown as Pool);
  sqlite.mockResolvedValue({ flights: 0, cache: 0, logs: 0 });
  postgres.mockResolvedValue({ skipped: false, threads: 0, checkpoints: 0, blobs: 0, writes: 0, usage: 0, bytes: 1024 });
});
afterEach(() => { process.env = environment; jest.restoreAllMocks(); jest.clearAllMocks(); });

it('reports the effective safe mode at startup without inspecting any store', () => {
  const untouched = { get options() { throw new Error('startup must not inspect SQLite'); } } as unknown as DataSource;
  new RetentionService(untouched);
  expect(Logger.prototype.log).toHaveBeenCalledWith('retention enabled=false dryRun=true');
});

it('does not connect to any store or collect data unless explicitly enabled', async () => {
  process.env.TRIP_CHAT_DATABASE_URL = 'postgres://synthetic.invalid/chat';
  process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = 'postgres://synthetic.invalid/quota';
  const untouched = { get options() { throw new Error('disabled task must not inspect SQLite'); } } as unknown as DataSource;
  const service = new RetentionService(untouched);
  await service.run();
  expect(Pool).not.toHaveBeenCalled();
  expect(sqlite).not.toHaveBeenCalled();
  expect(postgres).not.toHaveBeenCalled();
  await service.onModuleDestroy();
});

it('runs SQLite independently of the crawler and includes WAL bytes in storage warnings', async () => {
  process.env.DATA_RETENTION_ENABLED = 'true';
  process.env.DATA_RETENTION_SQLITE_WARN_MB = '1';
  process.env.CRAWLER_ENABLED = 'false';
  const directory = await mkdtemp(join(tmpdir(), 'retention-size-fixture-'));
  const database = join(directory, 'fixture.db');
  const service = new RetentionService({ options: { type: 'sqlite', database } } as DataSource);
  try {
    await writeFile(database, Buffer.alloc(700 * 1024));
    await writeFile(`${database}-wal`, Buffer.alloc(400 * 1024));
    await service.run();
    expect(sqlite).toHaveBeenCalledWith(database, expect.objectContaining({ dryRun: true }), expect.any(Date), expect.any(AbortSignal));
    expect(Logger.prototype.warn).toHaveBeenCalledWith('storage source=sqlite bytes=1126400 thresholdBytes=1048576');
    expect(Pool).not.toHaveBeenCalled();
  } finally { await service.onModuleDestroy(); await rm(directory, { recursive: true, force: true }); }
});

it('deduplicates a shared PostgreSQL connection and defaults to preview, even without a crawler', async () => {
  process.env.DATA_RETENTION_ENABLED = 'true';
  process.env.TRIP_AI_BUDGET_DATABASE_URL = 'postgres://synthetic.invalid/shared';
  process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = process.env.TRIP_AI_BUDGET_DATABASE_URL;
  const service = new RetentionService(dataSource);
  await service.run();
  expect(Pool).toHaveBeenCalledTimes(1);
  expect(postgres).toHaveBeenCalledWith(expect.anything(), new Set(['chat', 'usage', 'budget']),
    expect.objectContaining({ dryRun: true }), expect.any(Date), expect.any(AbortSignal));
  await service.onModuleDestroy();
});

it('reports storage warnings without connection strings or database error details', async () => {
  process.env.DATA_RETENTION_ENABLED = 'true';
  process.env.DATA_RETENTION_POSTGRES_WARN_MB = '1';
  process.env.TRIP_CHAT_DATABASE_URL = 'postgres://synthetic.invalid/private-connection';
  postgres.mockResolvedValue({ skipped: false, threads: 0, checkpoints: 0, blobs: 0, writes: 0, usage: 0, bytes: 2 * 1024 ** 2 });
  const service = new RetentionService(dataSource);
  await service.run();
  expect(Logger.prototype.warn).toHaveBeenCalledWith(expect.stringContaining('storage'));
  expect(JSON.stringify(jest.mocked(Logger.prototype.warn).mock.calls)).not.toContain('private-connection');
  postgres.mockRejectedValue(new Error('synthetic-private-error'));
  await service.run();
  expect(JSON.stringify(jest.mocked(Logger.prototype.warn).mock.calls)).not.toContain('synthetic-private-error');
  await service.onModuleDestroy();
});

it('handles idle pool errors without an unhandled error or credential disclosure', async () => {
  process.env.DATA_RETENTION_ENABLED = 'true';
  process.env.TRIP_CHAT_DATABASE_URL = 'postgres://synthetic.invalid/chat';
  const service = new RetentionService(dataSource);
  await service.run();
  const pool = jest.mocked(Pool).mock.results[0].value as Pool;
  expect(() => pool.emit('error', new Error('synthetic-private-idle-error'))).not.toThrow();
  expect(JSON.stringify(jest.mocked(Logger.prototype.warn).mock.calls)).not.toContain('synthetic-private');
  await service.onModuleDestroy();
});

it('keeps distinct database roles separate and proceeds after a target fails', async () => {
  process.env.DATA_RETENTION_ENABLED = 'true';
  process.env.TRIP_CHAT_DATABASE_URL = 'postgres://synthetic.invalid/chat';
  process.env.TRIP_AI_BUDGET_DATABASE_URL = 'postgres://synthetic.invalid/budget';
  process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = 'postgres://synthetic.invalid/usage';
  postgres.mockRejectedValueOnce(new Error('synthetic-private-connection-error'));
  const service = new RetentionService(dataSource);
  await service.run();
  expect(Pool).toHaveBeenCalledTimes(3);
  expect(postgres.mock.calls.map(call => [...call[1]])).toEqual([['chat'], ['usage'], ['budget']]);
  for (const result of jest.mocked(Pool).mock.results) expect(result.value.end).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(jest.mocked(Logger.prototype.warn).mock.calls)).not.toContain('synthetic-private');
  await service.onModuleDestroy();
});

it('cancels a sweep at its wall-clock deadline and does not start another target afterward', async () => {
  jest.useFakeTimers();
  process.env.DATA_RETENTION_ENABLED = 'true';
  process.env.TRIP_CHAT_DATABASE_URL = 'postgres://synthetic.invalid/chat';
  process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = 'postgres://synthetic.invalid/usage';
  postgres.mockImplementation(async (_pool, _roles, _config, _now, signal) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    signal.throwIfAborted();
    throw new Error('unreachable');
  });
  const service = new RetentionService(dataSource);
  try {
    const running = service.run();
    await jest.advanceTimersByTimeAsync(30_000);
    await running;
    expect(postgres).toHaveBeenCalledTimes(1);
    expect(postgres.mock.calls[0][4].aborted).toBe(true);
    await service.onModuleDestroy();
    await service.run();
    expect(postgres).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

it('rejects overlapping local runs and cancels active work at shutdown', async () => {
  process.env.DATA_RETENTION_ENABLED = 'true';
  process.env.TRIP_CHAT_DATABASE_URL = 'postgres://synthetic.invalid/chat';
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  postgres.mockImplementation(async (_pool, _roles, _config, _now, signal) => {
    ready();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    signal.throwIfAborted();
    throw new Error('unreachable');
  });
  const service = new RetentionService(dataSource);
  const first = service.run();
  await started;
  await service.run();
  expect(postgres).toHaveBeenCalledTimes(1);
  await service.onModuleDestroy();
  await first;
});
