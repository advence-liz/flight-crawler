import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AdminGuard } from '../../admin.guard';
import { SiteAuthService } from '../route/site-auth.service';
import { FlightController } from './flight.controller';
import { FlightService } from './flight.service';
import { FeatureUsageService } from '../usage/feature-usage.service';

let app: INestApplication, url: string;
const findFlightById = jest.fn();

beforeEach(async () => {
  findFlightById.mockReset().mockResolvedValue({ id: 123, origin: '北京', destination: '上海' });
  app = await NestFactory.create({ module: class FlightFixtureModule {}, controllers: [FlightController],
    providers: [AdminGuard, { provide: SiteAuthService, useValue: { user: async () => ({ isAdmin: true }) } },
      { provide: FlightService, useValue: { findFlightById } },
      { provide: FeatureUsageService, useValue: { record: jest.fn() } }] }, { logger: false });
  app.setGlobalPrefix('api'); await app.listen(0, '127.0.0.1'); url = await app.getUrl();
});

afterEach(async () => { await app.close(); });

it('rejects a non-numeric flight id with 400 instead of passing NaN into SQL', async () => {
  const response = await fetch(`${url}/api/flights/date-window`);
  expect(response.status).toBe(400);
  expect(findFlightById).not.toHaveBeenCalled();
});

it('still resolves a numeric flight id through the service as a number', async () => {
  const response = await fetch(`${url}/api/flights/123`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id: 123, origin: '北京', destination: '上海' });
  expect(findFlightById).toHaveBeenCalledWith(123);
});
