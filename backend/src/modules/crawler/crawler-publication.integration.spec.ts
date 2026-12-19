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
import { recoverCrawlCoverage } from './crawler-recovery';

jest.mock('puppeteer', () => ({ launch: jest.fn(async () => ({ close: jest.fn(async () => {}) })) }));

async function openDatabase(dir: string): Promise<DataSource> {
  const db = await new DataSource({ type: 'sqlite', database: join(dir, 'flights.db'), busyTimeout: 10000, entities: [Flight, Airport, QueryCache, CrawlerLog], synchronize: true }).initialize();
  await db.query('PRAGMA journal_mode = WAL;');
  await db.query('PRAGMA synchronous = NORMAL;');
  return db;
}

describe('real persisted crawler → independent readonly publication gate', () => {
  let dir: string;
  let db: DataSource;
  let flights: FlightService;
  let crawler: CrawlerService;
  const dates = [2, 3].map(offset => new Date(Date.now() + 8 * 3600000 + offset * 86400000).toISOString().slice(0, 10));
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'flight-coverage-integration-'));
    db = await openDatabase(dir);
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
      if (!result.success) {
        const logger = (crawler as any).logger;
        const messages = ['error', 'warn'].flatMap(kind => logger[kind].mock.calls.map((args: unknown[]) => args
          .map(arg => arg instanceof Error ? arg.message : String(arg)).join(' ')));
        throw new Error(`triggerCrawl failed: ${messages.join(' | ')}`);
      }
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

describe('12-18 regression: task exception preserves persisted coverage evidence and enables bounded recovery', () => {
  let dir: string;
  let db: DataSource;
  let flights: FlightService;
  let crawler: CrawlerService;
  const dates = [2, 3].map(offset => new Date(Date.now() + 8 * 3600000 + offset * 86400000).toISOString().slice(0, 10));
  const origins = ['广州', '宁波', '深圳'];
  const makeFlight = (origin: string, date: string, flightNo = 'HU7744', crawledAt = new Date()) => ({
    flightNo, origin, destination: origin === '广州' ? '深圳' : '广州',
    departureTime: new Date(`${date}T21:40:00Z`), arrivalTime: new Date(`${date}T23:40:00Z`),
    cardType: '2666权益卡航班', crawledAt,
  });
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'flight-coverage-12-18-'));
    db = await openDatabase(dir);
    await db.getRepository(Airport).save(origins.map(name => ({ name, city: name, enableCrawl: true })));
    flights = new FlightService(db.getRepository(Flight), db.getRepository(Airport), db.getRepository(QueryCache));
    crawler = new CrawlerService(flights, {} as any, {} as any, db.getRepository(CrawlerLog));
    (crawler as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  });
  afterEach(async () => { if (db.isInitialized) await db.destroy(); rmSync(dir, { recursive: true, force: true }); });
  function gate(taskId: number, start: string) {
    return spawnSync(process.execPath, [resolve(__dirname, '../../../scripts/check-crawl-coverage.cjs'), join(dir, 'flights.db'), String(taskId), '--run-start', start, '--closed'], { encoding: 'utf8', timeout: 35000 });
  }
  it('keeps failed-row errorCode and per-combo results through a task-level exception, fails closed, then repairs only the failed pair', async () => {
    const oldFlight = makeFlight('宁波', dates[0], 'HUOLD', new Date('2020-01-01'));
    await flights.saveFlights([oldFlight]);
    jest.spyOn(crawler as any, 'crawlSinglePageWithBrowser').mockImplementation(async (_browser: unknown, origin: unknown, date: unknown) => {
      if (origin === '宁波' && date === dates[0]) throw new Error('invalid_flight');
      return origin === '宁波' ? [] : [makeFlight(String(origin), String(date), `HU${String(origin).length}${String(date).slice(-2)}`)];
    });
    const originalComplete = (crawler as any).completeCrawlerLog.bind(crawler);
    let sabotage = 0;
    jest.spyOn(crawler as any, 'completeCrawlerLog').mockImplementation(async (logId: number, success: boolean, result: any) => {
      // The first two child-log completions fail (normal+exception path); the coverage catch still persists recovered evidence.
      if (logId === 2 && sabotage < 2) {
        sabotage++;
        throw new Error('log write failed https://private.invalid Cookie=secret-token');
      }
      return originalComplete(logId, success, result);
    });
    const start = new Date().toISOString();
    const result = await crawler.initializeRefreshFlightsByDateRange({ startDate: dates[0], endDate: dates[1] });
    expect(result.success).toBe(false);
    const logs = await db.getRepository(CrawlerLog).find({ order: { id: 'ASC' } });
    const parent = logs.find(log => log.parentId === null && log.taskType === 'refresh_flights')!;
    const children = logs.filter(log => log.parentId === parent.id);
    expect(children).toHaveLength(2);
    const affected = await db.getRepository(CrawlerLog).findOneByOrFail({ id: 2 });
    const affectedDetails = JSON.parse(affected.details);
    expect(affected.status).toBe('failed');
    expect(affected.airportCount).toBe(origins.length);
    expect(affectedDetails.originResults).toHaveLength(origins.length);
    expect(affectedDetails.originResults.find((row: any) => row.origin === '宁波')).toMatchObject({
      status: 'failed', attempts: 1, errorCode: 'invalid_flight',
    });
    expect(affected.errorMessage).not.toContain('private.invalid');
    expect(affected.errorMessage).not.toContain('secret-token');
    const parentDetails = JSON.parse(parent.details);
    expect(parentDetails.coverageReport).toMatchObject({ expected: 6, failed: 1, unqueried: 0, complete: false });
    expect(parent.status).toBe('failed');
    // Failed pair retains its old rows; confirmed pairs were persisted.
    expect(await db.getRepository(Flight).findOneBy({ flightNo: 'HUOLD' })).not.toBeNull();
    // Publication is refused while evidence is incomplete.
    await db.destroy();
    expect(gate(parent.id, start).status).toBe(1);

    // Reopen the same real SQLite database and repair only the failed pair.
    db = await openDatabase(dir);
    flights = new FlightService(db.getRepository(Flight), db.getRepository(Airport), db.getRepository(QueryCache));
    const recoveryStart = new Date().toISOString();
    const query = jest.fn(async (origin: string, date: string) => [makeFlight(origin, date, 'HUNEW')]);
    const recovered = await recoverCrawlCoverage({
      logRepository: db.getRepository(CrawlerLog), airportRepository: db.getRepository(Airport),
      flightRepository: db.getRepository(Flight), flightService: flights,
      parentId: parent.id, githubRunId: '50287637021', runStart: recoveryStart, query,
    });
    expect(query.mock.calls.map(call => call.slice(0, 2))).toEqual([['宁波', dates[0]]]);
    expect(recovered.success).toBe(true);
    expect(recovered.coverageReport).toMatchObject({ expected: 6, failed: 0, unqueried: 0, complete: true });
    expect(await db.getRepository(Flight).findOneBy({ flightNo: 'HUOLD' })).toBeNull();
    expect(await db.getRepository(Flight).findOneBy({ flightNo: 'HUNEW' })).not.toBeNull();
    await db.destroy();
    const audit = gate(recovered.taskId, recoveryStart);
    if (audit.status !== 0) throw new Error(audit.stdout + audit.stderr);
  });
});
