import { Module, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { AdminGuard } from '../../admin.guard';
import { SiteAuthService } from '../route/site-auth.service';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';

const record = jest.fn(async () => {});
const summary = jest.fn(async () => ({ pv: 2, uv: 1 }));
@Module({
  controllers: [AnalyticsController],
  providers: [AdminGuard, { provide: AnalyticsService, useValue: { record, summary } },
    { provide: SiteAuthService, useValue: { user: async (req: Request) => {
      if (!req.headers.cookie) throw new UnauthorizedException();
      return { isAdmin: req.headers.cookie === 'session=admin' };
    } } }],
})
class TestAnalyticsModule {}

describe('analytics HTTP boundary', () => {
  let app: INestApplication;
  let origin: string;
  const former = process.env.ANALYTICS_ORIGIN;
  beforeAll(async () => {
    process.env.ANALYTICS_ORIGIN = 'https://flight.example.test';
    app = await NestFactory.create(TestAnalyticsModule, { logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  });
  afterAll(async () => { await app?.close(); if (former === undefined) delete process.env.ANALYTICS_ORIGIN; else process.env.ANALYTICS_ORIGIN = former; });
  beforeEach(() => jest.clearAllMocks());

  const send = (body: unknown, source = process.env.ANALYTICS_ORIGIN!) => fetch(`${origin}/api/analytics/pageview`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: source }, body: JSON.stringify(body),
  });
  const event = () => ({ eventId: randomUUID(), visitorId: randomUUID(), path: '/guide', referrer: '' });
  it('returns 204 for valid payloads and rejects private fields before writing', async () => {
    const accepted = await send(event());
    expect(accepted.status).toBe(204);
    expect(accepted.headers.get('cache-control')).toBe('no-store');
    expect(record).toHaveBeenCalledTimes(1);
    for (const invalid of [{ ...event(), email: 'private@example.test' }, { ...event(), path: '/account?token=secret' }, { ...event(), referrer: 'https://example.test/private' }]) {
      expect((await send(invalid)).status).toBe(400);
    }
    expect(record).toHaveBeenCalledTimes(1);
    expect((await send(event(), 'https://other.example.test')).status).toBe(403);
  });

  it('protects reports with the real AdminGuard and rejects unknown query fields', async () => {
    expect((await fetch(`${origin}/api/analytics/summary`)).status).toBe(401);
    expect((await fetch(`${origin}/api/analytics/summary`, { headers: { cookie: 'session=member' } })).status).toBe(403);
    const response = await fetch(`${origin}/api/analytics/summary?startDate=2026-12-12&endDate=2026-12-12`, { headers: { cookie: 'session=admin' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ pv: 2, uv: 1 });
    expect(summary).toHaveBeenCalledWith('2026-12-12', '2026-12-12');
    expect((await fetch(`${origin}/api/analytics/summary?rawVisitorIds=true`, { headers: { cookie: 'session=admin' } })).status).toBe(400);
  });
});
