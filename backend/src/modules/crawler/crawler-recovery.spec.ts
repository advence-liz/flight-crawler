import { DataSource } from 'typeorm';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Flight } from '../flight/entities/flight.entity';
import { Airport } from '../flight/entities/airport.entity';
import { QueryCache } from '../route/entities/query-cache.entity';
import { FlightService } from '../flight/flight.service';
import { CrawlerLog, CrawlerTaskStatus, CrawlerTaskType } from './entities/crawler-log.entity';
import { summarizeCoverage, OriginResult } from './crawler-coverage';
import { recoverCrawlCoverage } from './crawler-recovery';

jest.mock('puppeteer', () => ({ launch: jest.fn() }));

// Real SQLite recovery tests can exceed Jest's 5s default under parallel CI load.
jest.setTimeout(30000);

async function openDatabase(directory: string): Promise<DataSource> {
  const db = await new DataSource({ type: 'sqlite', database: join(directory, 'flights.db'), busyTimeout: 10000, entities: [Flight, Airport, QueryCache, CrawlerLog], synchronize: true }).initialize();
  await db.query('PRAGMA journal_mode = WAL;');
  await db.query('PRAGMA synchronous = NORMAL;');
  return db;
}

// The source is injected; repositories and the replacement transaction are real native SQLite.
describe('bounded failed-pair recovery', () => {
  let db: DataSource;
  let directory: string;
  let service: FlightService;
  let donor: CrawlerLog;
  const dates = [2, 3].map(day => new Date(Date.now() + 8 * 3600000 + day * 86400000).toISOString().slice(0, 10));
  const origins = ['宁波', '广州', '深圳'];
  const flight = (origin: string, date: string, flightNo = 'HU1001', crawledAt = new Date()) => ({
    origin, destination: origin === '深圳' ? '广州' : '深圳', flightNo,
    departureTime: new Date(`${date}T21:40:00Z`), arrivalTime: new Date(`${date}T23:40:00Z`), crawledAt,
    cardType: '2666权益卡航班',
  });
  const logs = () => db.getRepository(CrawlerLog);
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'crawler-recovery-'));
    db = await openDatabase(directory);
    await db.getRepository(Airport).save(origins.map(name => ({ name, city: name, enableCrawl: true })));
    service = new FlightService(db.getRepository(Flight), db.getRepository(Airport), db.getRepository(QueryCache));
    const start = new Date(Date.now() - 60000), end = new Date(Date.now() - 30000);
    const results = dates.map((date, index) => ({ taskId: index + 1, date, success: false, count: index ? 0 : 1,
      originResults: origins.map((origin): OriginResult => ({ origin, status: origin === '宁波' ? 'failed' : origin === '广州' && !index ? 'success' : 'empty', count: origin === '广州' && !index ? 1 : 0, attempts: origin === '宁波' ? 2 : 1 })) }));
    donor = await logs().save({ taskType: CrawlerTaskType.REFRESH_FLIGHTS, status: CrawlerTaskStatus.FAILED, parentId: null,
      startTime: start, endTime: end, details: JSON.stringify({ executionPlan: { airportList: origins, dateRange: dates, totalDays: 2 }, coverageComplete: false, coverageReport: summarizeCoverage(origins, dates, results) }) });
    for (const result of results) await logs().save({ taskType: CrawlerTaskType.REFRESH_FLIGHTS_DAILY, status: CrawlerTaskStatus.FAILED,
      parentId: donor.id, startTime: start, endTime: end, details: JSON.stringify({ date: result.date, airports: origins, originResults: result.originResults }) });
    await service.saveFlights([flight('广州', dates[0], 'HU7777', start), ...dates.map(date => flight('宁波', date, 'HUOLD', new Date('2020-01-01')))]);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    try { if (db?.isInitialized) await db.destroy(); }
    finally { if (directory) rmSync(directory, { recursive: true, force: true }); }
  });
  const recover = (query: (origin: string, date: string, signal: AbortSignal) => Promise<Partial<Flight>[]>, extra = {}) => recoverCrawlCoverage({
    logRepository: logs(), airportRepository: db.getRepository(Airport), flightRepository: db.getRepository(Flight), flightService: service,
    parentId: donor.id, githubRunId: '12345', runStart: new Date().toISOString(), query, ...extra,
  });
  const history = () => db.query('SELECT * FROM crawler_logs WHERE id = ? OR parentId = ? ORDER BY id', [donor.id, donor.id]);
  it('preserves donor bytes and confirmed rows, and repairs only failed pairs with success/empty', async () => {
    const before = await history();
    const confirmed = await db.getRepository(Flight).findOneByOrFail({ flightNo: 'HU7777' });
    const query = jest.fn(async (origin: string, date: string) => date === dates[0] ? [flight(origin, date, 'HU2001')] : []);
    const created = jest.fn();
    const result = await recover(query, { onRootCreated: created });
    expect(result).toMatchObject({ success: true });
    // Bounded workers may begin in either order; verify the exact pair multiset.
    expect(query.mock.calls.map(args => args.slice(0, 2)).sort()).toEqual(dates.map(date => ['宁波', date]).sort());
    expect(await history()).toEqual(before);
    expect(await db.getRepository(Flight).findOneByOrFail({ flightNo: 'HU7777' })).toEqual(confirmed);
    expect(created).toHaveBeenCalledWith(result.taskId);
    const parent = await logs().findOneByOrFail({ id: result.taskId });
    expect(JSON.parse(parent.details)).toMatchObject({ recoverySource: { parentId: donor.id, githubRunId: '12345' }, executionPlan: JSON.parse(donor.details).executionPlan,
      coverageComplete: true, coverageReport: { version: 1, expected: 6, success: 2, empty: 4, failed: 0, unqueried: 0, invalid: 0, complete: true } });
    const children = await logs().findBy({ parentId: result.taskId });
    for (const child of children) {
      const details = JSON.parse(child.details);
      expect(Object.keys(details).sort()).toEqual(['airports', 'date', 'originResults']);
      expect(details.airports).toEqual(['宁波']);
      expect(details.originResults[0].attempts).toBe(1);
      expect(child.startTime >= parent.startTime && child.endTime <= parent.endTime).toBe(true);
    }
    expect(await db.getRepository(Flight).countBy({ origin: '宁波' })).toBe(1);
  });
  it('retries numeric source error codes without crashing the recovery worker', async () => {
    const calls = new Map<string, number>();
    const query = jest.fn(async (origin: string, date: string) => {
      const key = origin + date, count = (calls.get(key) ?? 0) + 1; calls.set(key, count);
      if (count === 1) throw Object.assign(new Error('retryable source failure'), { code: 123 });
      return [];
    });
    const result = await recover(query);
    expect(result).toMatchObject({ success: true });
    expect(query).toHaveBeenCalledTimes(4);
    expect(result.coverageReport).toMatchObject({ success: 1, empty: 5, failed: 0, unqueried: 0 });
  });
  it('retains old rows on source failure and never sums donor attempts into repair attempts', async () => {
    const before = await history();
    const old = await db.getRepository(Flight).findBy({ origin: '宁波' });
    let emittedId: number | undefined;
    const query = jest.fn(async () => { expect(emittedId).toBeGreaterThan(donor.id); throw Error('offline'); });
    const result = await recover(query, { onRootCreated: (id: number) => { emittedId = id; } });
    expect(emittedId).toBe(result.taskId);
    expect(result.success).toBe(false);
    expect(query).toHaveBeenCalledTimes(4);
    expect(await db.getRepository(Flight).findBy({ origin: '宁波' })).toEqual(old);
    expect(await history()).toEqual(before);
    const children = await logs().findBy({ parentId: result.taskId });
    expect(children.every(c => JSON.parse(c.details).originResults[0].attempts === 2)).toBe(true);
    expect(result.coverageReport).toMatchObject({ failed: 2, unqueried: 0, complete: false });
  });
  it.each(['stale', 'duplicate', 'missing', 'report', 'recovery', 'airports', 'unqueried', 'date', 'status', 'future'])('rejects invalid %s donor before any write/query', async reason => {
    const details = JSON.parse(donor.details);
    if (reason === 'stale') await logs().update(donor.id, { startTime: new Date(Date.now() - 2 * 86400000) });
    if (reason === 'future') await logs().update(donor.id, { endTime: new Date(Date.now() + 60000) });
    if (reason === 'recovery') { details.recoverySource = { parentId: 1, githubRunId: '1' }; await logs().update(donor.id, { details: JSON.stringify(details) }); }
    if (reason === 'report') { details.coverageReport.empty++; await logs().update(donor.id, { details: JSON.stringify(details) }); }
    if (reason === 'date') { details.executionPlan.dateRange = ['2027-01-04', '2027-01-06']; await logs().update(donor.id, { details: JSON.stringify(details) }); }
    if (reason === 'status') await logs().update(donor.id, { status: CrawlerTaskStatus.SUCCESS });
    if (reason === 'airports') await db.getRepository(Airport).save({ name: '杭州', city: '杭州', enableCrawl: true });
    const child = (await logs().findBy({ parentId: donor.id }))[0];
    if (reason === 'missing') await logs().delete(child.id);
    if (reason === 'duplicate') await logs().save({ ...child, id: undefined });
    if (reason === 'unqueried') { const d = JSON.parse(child.details); d.originResults[0] = { origin: '宁波', status: 'unqueried', count: 0, attempts: 0 }; await logs().update(child.id, { details: JSON.stringify(d) }); }
    const count = await logs().count();
    const query = jest.fn(async () => []);
    await expect(recover(query)).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
    expect(await logs().count()).toBe(count);
  });
  it('retries at most twice and bounds workers to three across dates', async () => {
    const details = JSON.parse(donor.details);
    const results = [];
    for (const child of await logs().findBy({ parentId: donor.id })) {
      const d = JSON.parse(child.details);
      d.originResults = origins.map(origin => ({ origin, status: 'failed', count: 0, attempts: 2 }));
      await logs().update(child.id, { details: JSON.stringify(d) });
      results.push({ taskId: child.id, date: d.date, success: false, count: 0, originResults: d.originResults });
    }
    details.coverageReport = summarizeCoverage(origins, dates, results);
    await logs().update(donor.id, { details: JSON.stringify(details) });
    let active = 0, peak = 0;
    const calls = new Map<string, number>();
    const result = await recover(async (origin, date) => {
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      const key = origin + date, attempt = (calls.get(key) || 0) + 1; calls.set(key, attempt);
      if (attempt === 1) throw Error('retry');
      return [];
    });
    if (!result.success) throw new Error(`recovery failed: ${result.error}`);
    expect(result.success).toBe(true);
    expect(peak).toBe(3);
    expect([...calls.values()]).toEqual([2, 2, 2, 2, 2, 2]);
    expect(active).toBe(0);
  });
  it('cancels cooperatively and awaits source shutdown and workers before returning', async () => {
    let active = 0, stopped = false;
    const stopSource = jest.fn(async () => { await new Promise(resolve => setTimeout(resolve, 5)); stopped = true; });
    const result = await recover(async (_origin, _date, signal) => {
      active++;
      try { await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })); throw Error('aborted'); }
      finally { active--; }
    }, { timeoutMs: 15, stopSource });
    expect(result.success).toBe(false);
    expect(active).toBe(0);
    expect(stopped).toBe(true);
    expect(stopSource).toHaveBeenCalledTimes(1);
    expect(result.coverageReport.complete).toBe(false);
  });
  it.each(['no failures', '33 failures', 'missing parent', 'stale reused flights', 'false empty', 'invalid source run', 'pre-cancelled'])('rejects %s without creating logs or querying', async reason => {
    const query = jest.fn(async () => []);
    const extra: Record<string, unknown> = {};
    if (reason === 'missing parent') extra.parentId = 99999;
    if (reason === 'invalid source run') extra.githubRunId = '0';
    if (reason === 'pre-cancelled') { const controller = new AbortController(); controller.abort(); extra.signal = controller.signal; }
    if (reason === 'stale reused flights') await db.getRepository(Flight).update({ flightNo: 'HU7777' }, { crawledAt: new Date('2020-01-01') });
    if (reason === 'false empty') await service.saveFlights([flight('深圳', dates[0])]);
    if (reason === 'no failures' || reason === '33 failures') {
      const details = JSON.parse(donor.details);
      const newDates = reason === '33 failures' ? Array.from({ length: 11 }, (_, i) => new Date(Date.parse('2027-01-04') + i * 86400000).toISOString().slice(0, 10)) : dates;
      await logs().delete({ parentId: donor.id });
      const results = newDates.map((date, index) => ({ taskId: index + 1, date, success: reason === 'no failures', count: 0,
        originResults: origins.map(origin => ({ origin, status: reason === 'no failures' ? 'empty' as const : 'failed' as const, count: 0, attempts: 1 })) }));
      for (const result of results) await logs().save({ taskType: CrawlerTaskType.REFRESH_FLIGHTS_DAILY,
        status: reason === 'no failures' ? CrawlerTaskStatus.SUCCESS : CrawlerTaskStatus.FAILED, parentId: donor.id,
        startTime: donor.startTime, endTime: donor.endTime, details: JSON.stringify({ date: result.date, airports: origins, originResults: result.originResults }) });
      details.executionPlan.dateRange = newDates; details.coverageReport = summarizeCoverage(origins, newDates, results);
      await logs().update(donor.id, { details: JSON.stringify(details) });
    }
    const count = await logs().count();
    await expect(recover(query, extra)).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
    expect(await logs().count()).toBe(count);
  });
  it('marks cleanup failure incomplete rather than publishing successful queries', async () => {
    const result = await recover(async () => [], { stopSource: async () => { throw Error('cleanup failed'); } });
    expect(result.success).toBe(false);
    expect(result.coverageReport).toMatchObject({ failed: 0, unqueried: 0, complete: false });
    expect((await logs().findOneByOrFail({ id: result.taskId })).status).toBe(CrawlerTaskStatus.FAILED);
  });
  it('rolls back invalid replacement data and preserves the failed pair rows', async () => {
    const old = await db.getRepository(Flight).findBy({ origin: '宁波' });
    const query = jest.fn(async (_origin: string, date: string) => [flight('广州', date)]);
    const result = await recover(query);
    expect(result.success).toBe(false);
    expect(query).toHaveBeenCalledTimes(2); // Deterministic validation errors are not retried.
    expect(await db.getRepository(Flight).findBy({ origin: '宁波' })).toEqual(old);
  });
  it('does not replace old rows with stale repair evidence', async () => {
    const old = await db.getRepository(Flight).findBy({ origin: '宁波' });
    const result = await recover(async (origin, date) => [flight(origin, date, 'HUSTALE', new Date('2020-01-01'))]);
    expect(result.success).toBe(false);
    expect(await db.getRepository(Flight).findBy({ origin: '宁波' })).toEqual(old);
  });
  it('clears stale destination caches as well as planning caches before publication', async () => {
    await db.getRepository(QueryCache).save(['destinations|宁波|old', 'explore|old'].map(cacheKey => ({
      cacheKey, data: JSON.stringify({ destinations: [] }), createdAt: new Date(), expireAt: new Date(Date.now() + 3600000),
    })));
    const result = await recover(async () => []);
    expect(result).toMatchObject({ success: true });
    expect(await db.getRepository(QueryCache).count()).toBe(0);
  });
  it('fails closed if flight query cache cleanup fails after otherwise successful repairs', async () => {
    jest.spyOn(service, 'clearQueryCache').mockRejectedValueOnce(new Error('cache unavailable'));
    const result = await recover(async () => []);
    expect(result.success).toBe(false);
    expect(result.coverageReport.complete).toBe(false);
    expect((await logs().findOneByOrFail({ id: result.taskId })).status).toBe(CrawlerTaskStatus.FAILED);
  });
  it('clears all flight query caches using the existing service', async () => {
    const clear = jest.spyOn(service, 'clearQueryCache');
    await recover(async () => []);
    expect(clear).toHaveBeenCalledWith();
  });
  it('fails closed when replacement discovers a newly enabled destination airport', async () => {
    const result = await recover(async (origin, date) => [{ ...flight(origin, date), destination: '杭州' }]);
    expect(result.success).toBe(false);
    expect(result.coverageReport.complete).toBe(false);
    expect(await db.getRepository(Airport).findOneBy({ name: '杭州', enableCrawl: true })).not.toBeNull();
    expect((await logs().findOneByOrFail({ id: result.taskId })).status).toBe(CrawlerTaskStatus.FAILED);
  });
  it('fails closed if enabled airport set changes during repair', async () => {
    let changed: Promise<Airport> | undefined;
    const result = await recover(async () => {
      changed ??= db.getRepository(Airport).save({ name: '杭州', city: '杭州', enableCrawl: true });
      await changed;
      return [];
    });
    expect(result.success).toBe(false);
    expect(result.coverageReport.complete).toBe(false);
    expect((await logs().findOneByOrFail({ id: result.taskId })).status).toBe(CrawlerTaskStatus.FAILED);
    expect(await db.getRepository(Flight).countBy({ origin: '宁波', flightNo: 'HUOLD' })).toBe(2);
  });
});

describe('recovery CLI contract without a dist build or source access', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { parseArgs, makeSource } = require('../../../scripts/recover-crawl-coverage.cjs');
  const puppeteer = jest.requireMock('puppeteer');
  afterEach(() => jest.resetAllMocks());
  it('uses one lazy browser and waits for in-flight source/browser cleanup on stop', async () => {
    let active = 0;
    let release: () => void = () => {};
    const finished = new Promise<void>(resolve => { release = resolve; });
    const browser = { process: () => null, close: jest.fn(async () => { release(); await finished; }) };
    puppeteer.launch.mockResolvedValue(browser);
    class SourceFixture {
      async crawlSinglePageWithBrowser() {
        active++;
        try { await finished; throw Error('browser closed'); }
        finally { active--; }
      }
    }
    const source = makeSource(SourceFixture);
    const controller = new AbortController();
    expect(puppeteer.launch).not.toHaveBeenCalled();
    const queries = ['宁波', '广州', '深圳'].map(origin => source.query(origin, '2027-01-04', controller.signal));
    const settled = Promise.allSettled(queries);
    // Let all three callbacks pass through the same already-resolved launch promise.
    await new Promise(resolve => setImmediate(resolve));
    expect(active).toBe(3);
    expect(puppeteer.launch).toHaveBeenCalledTimes(1);
    expect(puppeteer.launch.mock.calls[0][0]).toMatchObject({ protocolTimeout: 180000 });
    controller.abort();
    await source.stop();
    expect((await settled).every(result => result.status === 'rejected')).toBe(true);
    expect(active).toBe(0);
    expect(browser.close).toHaveBeenCalledTimes(1);
    await source.stop();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });
  it('waits for a pending browser launch before closing it on cancellation', async () => {
    let launch: (browser: unknown) => void = () => {};
    puppeteer.launch.mockImplementation(() => new Promise(resolve => { launch = resolve; }));
    const browser = { process: () => null, close: jest.fn(async () => {}) };
    class SourceFixture { async crawlSinglePageWithBrowser() { throw Error('must not query'); } }
    const source = makeSource(SourceFixture), controller = new AbortController();
    const query = source.query('宁波', '2027-01-04', controller.signal);
    const settled = Promise.allSettled([query]);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    const stop = source.stop();
    launch(browser);
    await stop;
    expect((await settled)[0].status).toBe('rejected');
    expect(browser.close).toHaveBeenCalledTimes(1);
  });
  it('accepts the fixed output names and preserves a positive source run string', () => {
    expect(parseArgs(['flights.db', '--source-run', '12345', '--run-start', '2026-12-13T00:00:00Z']))
      .toMatchObject({ sourceRun: '12345', outputName: 'task_id' });
    expect(parseArgs(['flights.db', '--source-run', '12345', '--run-start', '2026-12-13T00:00:00Z', '--output-name', 'recovery_task_id']))
      .toMatchObject({ outputName: 'recovery_task_id' });
  });
  it('accepts an exact source parent without changing the output name', () => {
    expect(parseArgs(['flights.db', '--source-run', '12345', '--run-start', '2026-12-13T00:00:00Z', '--source-parent', '859', '--output-name', 'recovery_task_id']))
      .toMatchObject({ sourceParent: 859, outputName: 'recovery_task_id' });
  });
  it.each([
    ['--source-parent', '0'], ['--source-parent', '-1'], ['--source-parent', '1e2'], ['--source-parent', '9007199254740992'],
    ['--source-run', '0'], ['--source-run', '-1'], ['--source-run', '12.3'], ['--source-run', '1e2'],
    ['--source-run', '9007199254740992'], ['--output-name', 'other'], ['--unknown', 'value'], ['--run-start', 'bad'],
  ])('rejects invalid %s %s', (flag, value) => {
    const args = ['flights.db', '--source-run', '12345', '--run-start', '2026-12-13T00:00:00Z'];
    const index = args.indexOf(flag);
    if (index >= 0) args[index + 1] = value; else args.push(flag, value);
    expect(() => parseArgs(args)).toThrow();
  });
  it('rejects duplicate flags and positional extras', () => {
    expect(() => parseArgs(['flights.db', '--source-run', '1', '--source-run', '2', '--run-start', '2026-12-13T00:00:00Z'])).toThrow();
    expect(() => parseArgs(['flights.db', 'extra'])).toThrow();
  });
});

describe('12-18 donor evidence compatibility and bounded repair', () => {
  let db: DataSource;
  let directory: string;
  let service: FlightService;
  const dates = Array.from({ length: 30 }, (_, i) => new Date(Date.now() + 8 * 3600000 + (i + 2) * 86400000).toISOString().slice(0, 10));
  const origins = Array.from({ length: 118 }, (_, i) => `机场${String(i).padStart(3, '0')}`);
  const failedPairs = [
    [origins[0], dates[0]],
    [origins[1], dates[1]],
    [origins[2], dates[2]],
  ];
  const isFailed = (origin: string, date: string) => failedPairs.some(([o, d]) => o === origin && d === date);
  const successPairs = new Set([`${origins[3]}@${dates[0]}`, `${origins[4]}@${dates[2]}`]);
  const isSuccess = (origin: string, date: string) => successPairs.has(`${origin}@${date}`);
  const makeFlight = (origin: string, date: string, crawledAt = new Date()) => ({
    origin, destination: origin === origins[5] ? origins[6] : origins[5], flightNo: 'HU1001',
    departureTime: new Date(`${date}T21:40:00Z`), arrivalTime: new Date(`${date}T23:40:00Z`), crawledAt,
    cardType: '2666权益卡航班',
  });
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'crawler-recovery-12-18-'));
    db = await openDatabase(directory);
    await db.getRepository(Airport).save(origins.map(name => ({ name, city: name, enableCrawl: true })));
    service = new FlightService(db.getRepository(Flight), db.getRepository(Airport), db.getRepository(QueryCache));
    const logs = db.getRepository(CrawlerLog);
    const start = new Date(Date.now() - 60000), end = new Date(Date.now() - 30000);
    const childResults = dates.map(date => ({
      date, airports: origins,
      originResults: origins.map((origin): OriginResult => isFailed(origin, date)
        ? { origin, status: 'failed', count: 0, attempts: date === dates[2] ? 1 : 2, ...(date === dates[2] ? {} : { errorCode: 'schedule_http_transient' }) }
        : isSuccess(origin, date)
          ? { origin, status: 'success', count: 1, attempts: 1 }
          : { origin, status: 'empty', count: 0, attempts: 1 }),
    }));
    // Legacy 12-18 parent summary: the task-exception day was collapsed into a result without originResults.
    const legacyTaskResults = childResults.map((child, index) => index === 2
      ? { taskId: index + 1, date: child.date, success: false, count: 0 }
      : { taskId: index + 1, date: child.date, success: !child.originResults.some(row => row.status === 'failed'), count: 1, originResults: child.originResults });
    const donor = await logs.save({
      taskType: CrawlerTaskType.REFRESH_FLIGHTS, status: CrawlerTaskStatus.FAILED, parentId: null,
      startTime: start, endTime: end,
      details: JSON.stringify({
        executionPlan: { airportList: origins, dateRange: dates, totalDays: 30 },
        taskResults: legacyTaskResults,
        coverageComplete: false,
        coverageReport: summarizeCoverage(origins, dates, legacyTaskResults),
      }),
    });
    for (const child of childResults) {
      await logs.save({
        taskType: CrawlerTaskType.REFRESH_FLIGHTS_DAILY,
        status: child.originResults.some(row => row.status === 'failed') ? CrawlerTaskStatus.FAILED : CrawlerTaskStatus.SUCCESS,
        parentId: donor.id, startTime: start, endTime: end, details: JSON.stringify(child),
      });
    }
    await service.saveFlights([...successPairs].map(key => {
      const [origin, date] = key.split('@');
      return makeFlight(origin, date);
    }));
    (global as any).__twelveEighteenDonorId = donor.id;
    (global as any).__twelveEighteenHistory = await logs.find({ where: [{ id: donor.id }], order: { id: 'ASC' } });
  });
  afterEach(async () => {
    try { if (db?.isInitialized) await db.destroy(); }
    finally { if (directory) rmSync(directory, { recursive: true, force: true }); }
  });
  it('recomputes 3 failed and 0 unqueried pairs from persisted children and queries only those 3 pairs', async () => {
    const donorId = (global as any).__twelveEighteenDonorId as number;
    const before = await db.getRepository(CrawlerLog).find({ where: { parentId: donorId }, order: { id: 'ASC' } });
    const query = jest.fn(async (origin: string, date: string) => [makeFlight(origin, date, new Date())]);
    const result = await recoverCrawlCoverage({
      logRepository: db.getRepository(CrawlerLog), airportRepository: db.getRepository(Airport),
      flightRepository: db.getRepository(Flight), flightService: service,
      parentId: donorId, githubRunId: '50287637021', runStart: new Date().toISOString(), query,
    });
    expect(result).toMatchObject({ success: true });
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls.map(call => call.slice(0, 2)).sort()).toEqual(failedPairs.map(pair => [...pair]).sort());
    expect(result.coverageReport).toMatchObject({ expected: 3540, failed: 0, unqueried: 0, complete: true });
    expect(result.coverageReport.success + result.coverageReport.empty).toBe(3540);
    expect(await db.getRepository(CrawlerLog).find({ where: { parentId: donorId }, order: { id: 'ASC' } })).toEqual(before);
    const repairChildren = await db.getRepository(CrawlerLog).find({ where: { parentId: result.taskId } });
    expect(repairChildren).toHaveLength(3);
    expect(repairChildren.every(child => JSON.parse(child.details).originResults.length === 1)).toBe(true);
  });
  it('accepts legacy collapse evidence reconstructed from children even without taskResults', async () => {
    const donorId = (global as any).__twelveEighteenDonorId as number;
    const logs = db.getRepository(CrawlerLog);
    const donor = await logs.findOneByOrFail({ id: donorId });
    const details = JSON.parse(donor.details);
    delete details.taskResults;
    await logs.update(donorId, { details: JSON.stringify(details) });
    const query = jest.fn(async (origin: string, date: string) => [makeFlight(origin, date, new Date())]);
    const result = await recoverCrawlCoverage({
      logRepository: logs, airportRepository: db.getRepository(Airport), flightRepository: db.getRepository(Flight),
      flightService: service, parentId: donorId, githubRunId: '50287637021', runStart: new Date().toISOString(), query,
    });
    expect(result).toMatchObject({ success: true });
    expect(query).toHaveBeenCalledTimes(3);
    expect(result.coverageReport).toMatchObject({ expected: 3540, failed: 0, unqueried: 0, complete: true });
  });
  it('still rejects a legacy report that is not explainable by validated taskResults', async () => {
    const donorId = (global as any).__twelveEighteenDonorId as number;
    const logs = db.getRepository(CrawlerLog);
    const donor = await logs.findOneByOrFail({ id: donorId });
    const details = JSON.parse(donor.details);
    details.coverageReport.unqueried = 0;
    await logs.update(donorId, { details: JSON.stringify(details) });
    const query = jest.fn(async () => []);
    await expect(recoverCrawlCoverage({
      logRepository: logs, airportRepository: db.getRepository(Airport), flightRepository: db.getRepository(Flight),
      flightService: service, parentId: donorId, githubRunId: '50287637021', runStart: new Date().toISOString(), query,
    })).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });
});

describe('repair error classification and sanitized evidence', () => {
  let db: DataSource;
  let directory: string;
  let service: FlightService;
  let donor: CrawlerLog;
  const dates = [2, 3].map(day => new Date(Date.now() + 8 * 3600000 + day * 86400000).toISOString().slice(0, 10));
  const origins = ['宁波', '广州'];
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'crawler-recovery-errors-'));
    db = await openDatabase(directory);
    await db.getRepository(Airport).save(origins.map(name => ({ name, city: name, enableCrawl: true })));
    service = new FlightService(db.getRepository(Flight), db.getRepository(Airport), db.getRepository(QueryCache));
    const logs = db.getRepository(CrawlerLog);
    const start = new Date(Date.now() - 60000), end = new Date(Date.now() - 30000);
    const results = dates.map((date, index) => ({
      taskId: index + 1, date, success: false, count: 0,
      originResults: origins.map((origin): OriginResult => origin === '宁波'
        ? { origin, status: 'failed', count: 0, attempts: 1, errorCode: 'invalid_flight' }
        : { origin, status: 'empty', count: 0, attempts: 1 }),
    }));
    donor = await logs.save({
      taskType: CrawlerTaskType.REFRESH_FLIGHTS, status: CrawlerTaskStatus.FAILED, parentId: null,
      startTime: start, endTime: end,
      details: JSON.stringify({ executionPlan: { airportList: origins, dateRange: dates }, coverageComplete: false, coverageReport: summarizeCoverage(origins, dates, results) }),
    });
    for (const result of results) await logs.save({
      taskType: CrawlerTaskType.REFRESH_FLIGHTS_DAILY, status: CrawlerTaskStatus.FAILED, parentId: donor.id,
      startTime: start, endTime: end, details: JSON.stringify({ date: result.date, airports: origins, originResults: result.originResults }),
    });
  });
  afterEach(async () => {
    try { if (db?.isInitialized) await db.destroy(); }
    finally { if (directory) rmSync(directory, { recursive: true, force: true }); }
  });
  const recover = (query: any) => recoverCrawlCoverage({
    logRepository: db.getRepository(CrawlerLog), airportRepository: db.getRepository(Airport),
    flightRepository: db.getRepository(Flight), flightService: service,
    parentId: donor.id, githubRunId: '12345', runStart: new Date().toISOString(), query,
  });
  it.each([
    ['schedule_upstream_rejected', 'schedule_upstream_rejected'],
    ['invalid_flight', 'invalid_flight'],
    ['schedule_query_failed', 'schedule_query_failed'],
  ])('does not retry %s repair failures and persists a sanitized errorCode', async (code, expectedCode) => {
    const query = jest.fn(async () => {
      throw Object.assign(new Error(`https://private.invalid Cookie=secret ${code}`), { code });
    });
    const result = await recover(query);
    expect(result.success).toBe(false);
    expect(query).toHaveBeenCalledTimes(2);
    const children = await db.getRepository(CrawlerLog).findBy({ parentId: result.taskId });
    for (const child of children) {
      const details = JSON.parse(child.details);
      expect(details.originResults[0]).toMatchObject({ status: 'failed', attempts: 1, errorCode: expectedCode });
    }
    const parent = await db.getRepository(CrawlerLog).findOneByOrFail({ id: result.taskId });
    expect(parent.errorMessage).not.toContain('private.invalid');
    expect(parent.errorMessage).not.toContain('secret');
    expect(childMessage(children)).not.toContain('private.invalid');
  });
  function childMessage(children: CrawlerLog[]) {
    return children.map(child => child.errorMessage).join('\n');
  }
});
