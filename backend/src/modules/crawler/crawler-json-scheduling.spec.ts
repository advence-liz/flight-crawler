import { EventEmitter } from 'node:events';
import * as puppeteer from 'puppeteer';
import { CrawlerService } from './crawler.service';
import { querySchedulePage, ScheduleError } from './hnair-json';

jest.mock('puppeteer', () => ({ launch: jest.fn() }));
jest.mock('./hnair-json', () => ({ ...jest.requireActual('./hnair-json'), querySchedulePage: jest.fn() }));

// Real task orchestration, JSON query lifecycle and shared gate; only upstream and Chrome are fixtures.
function fixture(airports = ['北京首都', '深圳', '大连', '伊犁伊宁']) {
  let logId = 0;
  const contexts: Array<{ close: jest.Mock }> = [];
  const browsers: any[] = [];
  const service: any = Object.assign(Object.create(CrawlerService.prototype), {
    activeJsonQueries: new Set(), stopRequested: false, isCrawlerRunning: false,
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    flightService: {
      getEnabledOriginAirports: jest.fn().mockResolvedValue(airports),
      replaceFlightsByOriginAndDate: jest.fn().mockResolvedValue({ deleted: 0, saved: 0 }),
      discoverAirportsFromFlights: jest.fn(),
    },
    crawlerLogRepository: { update: jest.fn() },
    createCrawlerLog: jest.fn(async () => ({ id: ++logId })),
    updateCrawlerLog: jest.fn(), completeCrawlerLog: jest.fn(), clearPlanCaches: jest.fn(),
  });
  jest.mocked(puppeteer.launch).mockImplementation(async () => {
    const browser: any = Object.assign(new EventEmitter(), {
      connected: true, isConnected: () => true,
      close: jest.fn().mockResolvedValue(undefined),
      createBrowserContext: jest.fn(async () => {
        const context = { newPage: jest.fn().mockResolvedValue({}), close: jest.fn().mockResolvedValue(undefined) };
        contexts.push(context); return context;
      }),
    });
    browsers.push(browser); return browser;
  });
  let active = 0, peak = 0;
  const starts: number[] = [];
  jest.mocked(querySchedulePage).mockImplementation(async (_page, _origin, _date, _cards, signal) => {
    starts.push(Date.now()); peak = Math.max(peak, ++active);
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
        const abort = () => { cleanup(); reject(new Error('aborted')); };
        const timer = setTimeout(() => { cleanup(); resolve(); }, 2200);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      return [];
    } finally { active--; }
  });
  return { service, contexts, browsers, starts, peak: () => peak };
}

const dates = ['2099-01-01', '2099-01-02', '2099-01-03', '2099-01-04'];
const options = { startDate: dates[0], endDate: dates[3] };

describe('formal JSON scheduling stays globally bounded at four queries', () => {
  const original = process.env.CRAWLER_STRATEGY;
  beforeEach(() => { process.env.CRAWLER_STRATEGY = 'json'; jest.useFakeTimers(); jest.clearAllMocks(); });
  afterEach(() => {
    jest.useRealTimers();
    if (original === undefined) delete process.env.CRAWLER_STRATEGY;
    else process.env.CRAWLER_STRATEGY = original;
  });

  it('reports the real JSON worker counts, global cap and interval without launching Chrome', async () => {
    const { service } = fixture();
    const result = await service.initializeRefreshFlightsByDateRange({ ...options, planOnly: true });
    expect(result.executionPlan).toMatchObject({ strategy: 'json', dateConcurrency: 4, airportConcurrency: 4, maxQueryConcurrency: 4, queryStartIntervalMs: 550 });
    expect(result.executionPlan.taskList.every((task: any) => task.crawlerInfo.maxConcurrency === 4)).toBe(true);
    expect(result.executionPlan.estimatedTime).toContain('JSON');
    const discovery = await service.initializeDiscoverAirports(1, true);
    expect(discovery.executionPlan.taskList[0].crawlerInfo.maxConcurrency).toBe(4);
    expect(puppeteer.launch).not.toHaveBeenCalled();
  });

  it.each([
    { airports: ['北京首都', '深圳', '大连', '伊犁伊宁'], days: 4 },
    { airports: ['北京首都'], days: 4 },
    { airports: ['北京首都', '深圳', '大连', '伊犁伊宁'], days: 1 },
  ])('fills four slots across dates/origins but never multiplies into sixteen: %j', async ({ airports, days }) => {
    const { service, contexts, browsers, starts, peak } = fixture(airports);
    const pending = service.initializeRefreshFlightsByDateRange({ startDate: dates[0], endDate: dates[days - 1] });
    await jest.advanceTimersByTimeAsync(20000);
    const result = await pending;
    expect(result.success).toBe(true);
    expect(peak()).toBe(4);
    expect(starts).toHaveLength(days * airports.length);
    expect(starts.slice(1).every((start, i) => start - starts[i] >= 550)).toBe(true);
    expect(service.flightService.replaceFlightsByOriginAndDate).toHaveBeenCalledTimes(days * airports.length);
    expect(new Set(jest.mocked(querySchedulePage).mock.calls.map(([, origin, date]) => `${origin}@${date}`)).size).toBe(days * airports.length);
    expect(jest.mocked(querySchedulePage).mock.calls.every(([, , , cards]) => cards.join(',') === '666权益卡航班,2666权益卡航班')).toBe(true);
    expect(browsers).toHaveLength(days);
    expect(contexts.every(context => context.close.mock.calls.length === 1)).toBe(true);
    expect(browsers.every(browser => browser.close.mock.calls.length === 1)).toBe(true);
    expect(service.activeJsonQueries.size).toBe(0);
    expect(service.isCrawlerRunning).toBe(false);
  });

  it('starts each query deadline only after the shared gate grants a slot', async () => {
    const { service } = fixture();
    jest.mocked(querySchedulePage).mockImplementation(async (_page, _origin, _date, _cards, signal) => {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
        const abort = () => { cleanup(); reject(new Error('aborted')); };
        const timer = setTimeout(() => { cleanup(); resolve(); }, 20000);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      return [];
    });
    // Four waves of 4 queries at 20s each: the last wave waits 60s in the gate queue,
    // longer than the 45s per-query deadline, but must not fail before it starts.
    const pending = service.initializeRefreshFlightsByDateRange(options);
    await jest.advanceTimersByTimeAsync(100000);
    const result = await pending;
    expect(result.success).toBe(true);
    expect(querySchedulePage).toHaveBeenCalledTimes(16);
    expect(service.flightService.replaceFlightsByOriginAndDate).toHaveBeenCalledTimes(16);
  });

  it('retries a transient SQLITE_BUSY replacement once in JSON mode', async () => {
    jest.useRealTimers();
    const { service } = fixture(['北京首都']);
    jest.mocked(querySchedulePage).mockResolvedValue([]);
    jest.mocked(service.flightService.replaceFlightsByOriginAndDate)
      .mockRejectedValueOnce(Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }))
      .mockResolvedValueOnce({ deleted: 0, saved: 0 });
    const result = await service.initializeRefreshFlightsByDateRange({ startDate: dates[0], endDate: dates[0] });
    expect(result.success).toBe(true);
    expect(service.flightService.replaceFlightsByOriginAndDate).toHaveBeenCalledTimes(2);
  }, 10000);

  it('also fills four slots for cold airport discovery through the same real JSON gate', async () => {
    const { service, starts, peak } = fixture();
    const pending = service.executeDiscoverAirportsBackground(1, 1, ['北京首都', '深圳', '大连', '伊犁伊宁'], [dates[0]]);
    await jest.advanceTimersByTimeAsync(10000);
    await pending;
    expect(peak()).toBe(4);
    expect(starts).toHaveLength(4);
    expect(service.completeCrawlerLog).toHaveBeenCalledWith(1, true, expect.anything());
  });

  it('refusal stops active and queued work across ALL date workers, without retrying or writing failed rows', async () => {
    const { service, starts, contexts } = fixture();
    const ordinary = jest.mocked(querySchedulePage).getMockImplementation()!;
    jest.mocked(querySchedulePage).mockImplementationOnce(async () => {
      starts.push(Date.now());
      await new Promise(resolve => setTimeout(resolve, 1700));
      throw new ScheduleError('refused', 'schedule_upstream_rejected');
    }).mockImplementation(ordinary);
    const pending = service.initializeRefreshFlightsByDateRange(options);
    await jest.advanceTimersByTimeAsync(20000);
    const result = await pending;
    expect(result.success).toBe(false);
    expect(querySchedulePage).toHaveBeenCalledTimes(4);
    expect(service.flightService.replaceFlightsByOriginAndDate).not.toHaveBeenCalled();
    expect(contexts.every(context => context.close.mock.calls.length === 1)).toBe(true);
    expect(service.stopRequested).toBe(true);
    expect(service.activeJsonQueries.size).toBe(0);
    expect(service.isCrawlerRunning).toBe(false);
  });

  it('forceStop cancels queued/active queries and holds task ownership until cleanup drains', async () => {
    const { service, contexts } = fixture();
    const pending = service.initializeRefreshFlightsByDateRange(options);
    await jest.advanceTimersByTimeAsync(1650);
    expect(querySchedulePage).toHaveBeenCalledTimes(4);
    contexts.forEach(context => context.close.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 500))));
    await service.forceStop();
    expect(service.isCrawlerRunning).toBe(true);
    await jest.advanceTimersByTimeAsync(10000);
    expect((await pending).success).toBe(false);
    expect(querySchedulePage).toHaveBeenCalledTimes(4);
    expect(service.flightService.replaceFlightsByOriginAndDate).not.toHaveBeenCalled();
    expect(service.activeJsonQueries.size).toBe(0);
    expect(service.isCrawlerRunning).toBe(false);
  });

  it('keeps the default DOM worker counts and does not opt into JSON', async () => {
    delete process.env.CRAWLER_STRATEGY;
    const { service } = fixture();
    const result = await service.initializeRefreshFlightsByDateRange({ ...options, planOnly: true });
    expect(result.executionPlan).toMatchObject({ strategy: 'dom', dateConcurrency: 10, airportConcurrency: 3 });
    expect(result.executionPlan.taskList[0].crawlerInfo.maxConcurrency).toBe(3);
    expect(puppeteer.launch).not.toHaveBeenCalled();
    expect(querySchedulePage).not.toHaveBeenCalled();
  });
});
