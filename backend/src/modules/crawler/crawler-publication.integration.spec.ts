import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { spawnSync } from 'child_process';
import { DataSource } from 'typeorm';
import { Flight } from '../flight/entities/flight.entity';
import { Airport } from '../flight/entities/airport.entity';
import { QueryCache } from '../route/entities/query-cache.entity';
import { FlightService } from '../flight/flight.service';
import { CrawlerLog } from './entities/crawler-log.entity';
import { CrawlerService } from './crawler.service';

jest.mock('puppeteer', () => ({ launch: jest.fn(async () => ({ close: jest.fn(async () => {}) })) }));

describe('real persisted crawler → independent readonly publication gate', () => {
  let dir: string;
  let db: DataSource;
  let flights: FlightService;
  let crawler: CrawlerService;
  const dates = [2, 3].map(offset => new Date(Date.now() + 8 * 3600000 + offset * 86400000).toISOString().slice(0, 10));
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'flight-coverage-integration-'));
    db = await new DataSource({ type: 'sqlite', database: join(dir, 'flights.db'), entities: [Flight, Airport, QueryCache, CrawlerLog], synchronize: true }).initialize();
    await db.getRepository(Airport).save(['广州', '宁波'].map(name => ({ name, city: name, enableCrawl: true })));
    flights = new FlightService(db.getRepository(Flight), db.getRepository(Airport), db.getRepository(QueryCache));
    crawler = new CrawlerService(flights, {} as any, {} as any, db.getRepository(CrawlerLog));
    (crawler as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  });
  afterEach(async () => { if (db.isInitialized) await db.destroy(); rmSync(dir, { recursive: true, force: true }); });
  const flight = (date: string) => ({ flightNo: 'HU7744', origin: '宁波', destination: '深圳', departureTime: new Date(`${date}T21:40:00Z`), arrivalTime: new Date(new Date(`${date}T00:05:00Z`).getTime() + 86400000), cardType: '2666权益卡航班', crawledAt: new Date() });
  function gate(taskId: number, start: string) {
    return spawnSync(process.execPath, [resolve(__dirname, '../../../scripts/check-crawl-coverage.cjs'), join(dir, 'flights.db'), String(taskId), '--run-start', start, '--closed'], { encoding: 'utf8', timeout: 35000 });
  }
  it('accepts real successful/empty/retried/compensated outcomes without fixtures for DB or gate', async () => {
    let failed = false;
    jest.spyOn(crawler as any, 'crawlSinglePageWithBrowser').mockImplementation(async (_browser: unknown, origin: unknown, date: unknown) => {
      if (origin === '宁波' && date === dates[0]) {
        if (!failed) { failed = true; throw new Error('temporary timeout'); }
        return [flight(String(date))];
      }
      return [];
    });
    const start = new Date().toISOString();
    const result = await crawler.initializeRefreshFlightsByDateRange({ startDate: dates[0], endDate: dates[1] });
    expect(result.success).toBe(true);
    const parent = await db.getRepository(CrawlerLog).findOneByOrFail({ parentId: null as any, taskType: 'refresh_flights' as any });
    expect(JSON.parse(parent.details).coverageReport).toMatchObject({ expected: 6, success: 1, empty: 5, complete: true });
    await db.destroy();
    const audit = gate(parent.id, start);
    expect({ status: audit.status, error: audit.stderr, output: audit.stdout }).toMatchObject({ status: 0 });
    expect(audit.stdout).toContain('expected=6 success=1 empty=5 failed=0 unqueried=0');
  });
  it('completes a cold JSON initialization with real SQLite and task logs', async () => {
    const original = process.env.CRAWLER_STRATEGY;
    process.env.CRAWLER_STRATEGY = 'json';
    try {
      await db.getRepository(Airport).clear();
      jest.spyOn(crawler as any, 'crawlSinglePageWithBrowser').mockImplementation(async (_browser: unknown, origin: unknown, date: unknown) => [{
        flightNo: 'HU7744', origin: String(origin), destination: origin === '海口' ? '深圳' : '海口',
        departureTime: new Date(`${date}T08:00:00Z`), arrivalTime: new Date(`${date}T11:00:00Z`),
        cardType: '666权益卡航班,2666权益卡航班', crawledAt: new Date(),
      }]);
      const result = await crawler.triggerCrawl();
      expect(result.success).toBe(true);
      expect(result.count).toBeGreaterThan(0);
      const roots = (await db.getRepository(CrawlerLog).find()).filter(log => log.parentId === null);
      expect(roots.map(log => log.taskType)).toEqual(['discover_airports', 'refresh_flights']);
      expect(roots.every(log => log.status === 'success')).toBe(true);
      expect(JSON.parse(roots[1].details).coverageReport.complete).toBe(true);
      expect((crawler as any).isCrawlerRunning).toBe(false);
    } finally {
      if (original === undefined) delete process.env.CRAWLER_STRATEGY;
      else process.env.CRAWLER_STRATEGY = original;
    }
  });
  it('rejects an initial-origin failure despite usable peers and preserves its old data', async () => {
    await flights.saveFlights([{ ...flight(dates[0]), flightNo: 'HU1001', crawledAt: new Date('2020-01-01') }]);
    jest.spyOn(crawler as any, 'crawlSinglePageWithBrowser').mockImplementation(async (_browser: unknown, origin: unknown) => {
      if (origin === '宁波') throw new Error('source unavailable');
      return [];
    });
    const start = new Date().toISOString();
    const result = await crawler.initializeRefreshFlightsByDateRange({ startDate: dates[0], endDate: dates[1] });
    expect(result.success).toBe(false);
    expect((await db.getRepository(Flight).find()).map(row => row.flightNo)).toEqual(['HU1001']);
    const parent = await db.getRepository(CrawlerLog).findOneByOrFail({ taskType: 'refresh_flights' as any });
    expect(JSON.parse(parent.details).coverageReport.failed).toBe(2);
    await db.destroy();
    const rejected = gate(parent.id, start);
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toContain('"failed":2');
    expect(rejected.stdout).toContain('宁波');
  });
});
