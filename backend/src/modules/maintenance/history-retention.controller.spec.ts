import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AdminGuard } from '../../admin.guard';
import { SiteAuthService } from '../route/site-auth.service';
import { FlightMcpQuota } from '../route/flight-mcp-quota';
import { HistoryRetentionController } from './history-retention.controller';
import { HistoryRetentionService } from './history-retention.service';
const origin = 'https://fixture.example.test';
let app: INestApplication, url: string, active: boolean, cleanup: jest.Mock, status: jest.Mock;
const former = process.env.SITE_ADMIN_EMAIL;
beforeEach(async () => {
  process.env.SITE_ADMIN_EMAIL = 'admin@example.test'; active = true;
  const auth = new SiteAuthService({ siteUser: async () => ({ id: 'quota', active }) } as unknown as FlightMcpQuota);
  Reflect.set(auth, 'config', { origin });
  Reflect.set(auth, 'runtime', { close: async () => {}, session: async (headers: { cookie?: string }) => headers.cookie === 'fixture=admin'
    ? { id: 'admin', email: 'admin@example.test', emailVerified: true } : headers.cookie === 'fixture=member' ? { id: 'member', email: 'member@example.test', emailVerified: true } : null });
  status = jest.fn().mockReturnValue({ days: 90, recoveryEnabled: false });
  cleanup = jest.fn(async (dryRun: boolean, authorize: () => Promise<void>) => { await authorize(); return { dryRun }; });
  app = await NestFactory.create({ module: class HistoryFixture {}, controllers: [HistoryRetentionController], providers: [AdminGuard,
    { provide: SiteAuthService, useValue: auth }, { provide: HistoryRetentionService, useValue: { status, cleanup } }] }, { logger: false });
  app.setGlobalPrefix('api'); await app.listen(0, '127.0.0.1'); url = await app.getUrl();
});
afterEach(async () => { await app.close(); if (former === undefined) delete process.env.SITE_ADMIN_EMAIL; else process.env.SITE_ADMIN_EMAIL = former; });
const call = (method: string, cookie: string, body?: unknown, source?: string) => fetch(`${url}/api/admin/history-retention`, { method,
  headers: { ...(cookie ? { cookie } : {}), ...(source ? { origin: source } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000) });
it('denies guests and members before any status or cleanup operation', async () => {
  for (const [cookie, code] of [['', 401], ['fixture=member', 403]] as const) {
    expect((await call('GET', cookie)).status).toBe(code);
    expect((await call('POST', cookie, { mode: 'apply', confirm: 'expire-history' }, origin)).status).toBe(code);
  }
  expect(status).not.toHaveBeenCalled(); expect(cleanup).not.toHaveBeenCalled();
});
it('requires same-origin writes and exact irreversible-cleanup confirmation', async () => {
  const response = await call('GET', 'fixture=admin'); expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
  expect((await call('POST', 'fixture=admin', { mode: 'preview' })).status).toBe(403);
  for (const body of [{ mode: 'apply' }, { mode: 'apply', confirm: 'yes' }, { mode: 'preview', days: 1 }])
    expect((await call('POST', 'fixture=admin', body, origin)).status).toBe(400);
  expect((await call('POST', 'fixture=admin', { mode: 'preview' }, origin)).status).toBe(200);
  expect((await call('POST', 'fixture=admin', { mode: 'apply', confirm: 'expire-history' }, origin)).status).toBe(200);
});
it('preserves revoked administrator denial before mutation', async () => {
  cleanup.mockImplementationOnce(async (_dryRun: boolean, authorize: () => Promise<void>) => { active = false; await authorize(); });
  expect((await call('POST', 'fixture=admin', { mode: 'apply', confirm: 'expire-history' }, origin)).status).toBe(403);
});
