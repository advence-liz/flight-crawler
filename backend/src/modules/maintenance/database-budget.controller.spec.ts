import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AdminGuard } from '../../admin.guard';
import { SiteAuthService } from '../route/site-auth.service';
import { FlightMcpQuota } from '../route/flight-mcp-quota';
import { DatabaseBudgetController } from './database-budget.controller';
import { DatabaseBudgetService } from './database-budget.service';

const origin = 'https://fixture.example.test';
let app: INestApplication, url: string;
let active = true, applied = false;
let status: jest.Mock, cleanup: jest.Mock;
const former = process.env.SITE_ADMIN_EMAIL;
beforeEach(async () => {
  process.env.SITE_ADMIN_EMAIL = 'admin@example.test'; active = true; applied = false;
  const auth = new SiteAuthService({ siteUser: async () => ({ id: 'quota', active }) } as unknown as FlightMcpQuota);
  Reflect.set(auth, 'config', { origin });
  Reflect.set(auth, 'runtime', { close: async () => {}, session: async (headers: { cookie?: string }) => headers.cookie === 'fixture=admin' ? { id: 'admin', name: 'Fixture', email: 'admin@example.test', emailVerified: true }
    : headers.cookie === 'fixture=member' ? { id: 'member', name: 'Fixture', email: 'member@example.test', emailVerified: true } : null });
  status = jest.fn().mockResolvedValue({ enabled: true, scope: 'database-not-neon-project' });
  cleanup = jest.fn(async (dryRun: boolean, authorize: () => Promise<void>) => { await authorize(); applied = !dryRun; return { dryRun, targets: [] }; });
  app = await NestFactory.create({ module: class BudgetFixtureModule {}, controllers: [DatabaseBudgetController], providers: [AdminGuard,
    { provide: SiteAuthService, useValue: auth }, { provide: DatabaseBudgetService, useValue: { status, cleanup } }] }, { logger: false });
  app.setGlobalPrefix('api'); await app.listen(0, '127.0.0.1'); url = await app.getUrl();
});
afterEach(async () => { await app.close(); if (former === undefined) delete process.env.SITE_ADMIN_EMAIL; else process.env.SITE_ADMIN_EMAIL = former; });
const call = (method: 'GET' | 'POST', cookie: string, body?: unknown, source?: string) => fetch(`${url}/api/admin/database-budget${method === 'POST' ? '/checkpoints' : ''}`, {
  method, headers: { ...(cookie ? { cookie } : {}), ...(source ? { origin: source } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000),
});

it('protects both monitoring and cleanup from guests and regular accounts', async () => {
  for (const [cookie, code] of [['', 401], ['fixture=member', 403]] as const) {
    expect((await call('GET', cookie)).status).toBe(code);
    expect((await call('POST', cookie, { mode: 'preview' }, origin)).status).toBe(code);
  }
  expect(status).not.toHaveBeenCalled(); expect(cleanup).not.toHaveBeenCalled();
});

it('requires exact Origin and explicit cleanup confirmation, rejects extra fields', async () => {
  const read = await call('GET', 'fixture=admin');
  expect(read.status).toBe(200); expect(read.headers.get('cache-control')).toBe('no-store');
  expect((await call('POST', 'fixture=admin', { mode: 'preview' })).status).toBe(403);
  for (const body of [{ mode: 'apply' }, { mode: 'apply', confirm: 'yes' }, { mode: 'preview', sql: 'ignored' }]) {
    expect((await call('POST', 'fixture=admin', body, origin)).status).toBe(400);
  }
  expect(cleanup).not.toHaveBeenCalled();
  expect((await call('POST', 'fixture=admin', { mode: 'preview' }, origin)).status).toBe(200); expect(applied).toBe(false);
  expect((await call('POST', 'fixture=admin', { mode: 'apply', confirm: 'prune-checkpoints' }, origin)).status).toBe(200); expect(applied).toBe(true);
});

it('revalidates the administrator after initial guard authorization before writing', async () => {
  cleanup.mockImplementationOnce(async (dryRun: boolean, authorize: () => Promise<void>) => { active = false; await authorize(); applied = !dryRun; });
  expect((await call('POST', 'fixture=admin', { mode: 'apply', confirm: 'prune-checkpoints' }, origin)).status).toBe(403);
  expect(applied).toBe(false);
});
