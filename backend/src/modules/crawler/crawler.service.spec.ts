import { EventEmitter } from 'node:events';
import { CrawlerService } from './crawler.service';
import * as puppeteer from 'puppeteer';
import * as json from './hnair-json';

jest.mock('puppeteer', () => ({ launch: jest.fn() }));

describe('crawler strategy routing', () => {
  const original = process.env.CRAWLER_STRATEGY;
  afterEach(() => {
    if (original === undefined) delete process.env.CRAWLER_STRATEGY;
    else process.env.CRAWLER_STRATEGY = original;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });
  const invoke = (service: any) => Reflect.apply(CrawlerService.prototype['crawlFlightsByDate'], service, ['北京首都', '2026-12-16', ['666权益卡航班', '2666权益卡航班']]);
  it.each([undefined, 'dom'])('keeps old implementation for %s', async value => {
    if (value === undefined) delete process.env.CRAWLER_STRATEGY;
    else process.env.CRAWLER_STRATEGY = value;
    const service = { crawlDomFlightsByDate: jest.fn().mockResolvedValue(['legacy']), crawlJsonFlightsByDate: jest.fn() };
    await expect(invoke(service)).resolves.toEqual(['legacy']);
    expect(service.crawlJsonFlightsByDate).not.toHaveBeenCalled();
  });
  it.each(['dom', 'json'])('leaves normalization-sensitive deduplication to persistence for %s', async strategy => {
    process.env.CRAWLER_STRATEGY = strategy;
    const flight = { flightNo: 'HU1234', origin: '北京首都', destination: '深圳', departureTime: new Date('2026-12-16T07:30Z'), cardType: '666权益卡航班' };
    const rows = [flight, { ...flight }, { ...flight, cardType: '2666权益卡航班' }];
    const service = { crawlDomFlightsByDate: jest.fn().mockResolvedValue(rows), crawlJsonFlightsByDate: jest.fn().mockResolvedValue(rows) };
    expect(await invoke(service)).toHaveLength(3);
  });
  it('explicitly chooses JSON without DOM fallback', async () => {
    process.env.CRAWLER_STRATEGY = 'json';
    const service = { crawlDomFlightsByDate: jest.fn(), crawlJsonFlightsByDate: jest.fn().mockRejectedValue(new Error('business_failure')) };
    await expect(invoke(service)).rejects.toThrow('business_failure');
    expect(service.crawlDomFlightsByDate).not.toHaveBeenCalled();
  });
  it('rejects invalid config without opening pages', async () => {
    process.env.CRAWLER_STRATEGY = 'typo';
    await expect(invoke({})).rejects.toThrow('invalid_schedule_strategy');
  });
  it.each(['context', 'page'])('releases a hung %s setup at 120 seconds and closes late resources', async stage => {
    jest.useFakeTimers();
    let release!: (value: any) => void;
    const delayed = new Promise(resolve => { release = resolve; });
    const page = { close: jest.fn().mockResolvedValue(undefined) };
    const context = { newPage: jest.fn().mockReturnValue(stage === 'page' ? delayed : Promise.resolve(page)), close: jest.fn().mockResolvedValue(undefined) };
    const browser = Object.assign(new EventEmitter(), { connected: true, createBrowserContext: jest.fn().mockReturnValue(stage === 'context' ? delayed : Promise.resolve(context)) });
    const service = { browser, activeJsonQueries: new Set() };
    let outcome = 'pending';
    const pending = Reflect.apply(CrawlerService.prototype['crawlJsonFlightsByDate'], service, ['北京首都', '2026-12-16', ['666权益卡航班']])
      .then(() => { outcome = 'resolved'; }, (error: Error) => { outcome = error.message; });
    await jest.advanceTimersByTimeAsync(120000);
    expect(outcome).toBe('schedule_query_timeout');
    release(stage === 'context' ? context : page);
    await jest.advanceTimersByTimeAsync(0);
    await pending;
    expect(context.close).toHaveBeenCalled();
    expect(service.activeJsonQueries.size).toBe(0);
    expect(browser.listenerCount('disconnected')).toBe(0);
  });
  it('bounds cleanup when closing a context also hangs', async () => {
    jest.useFakeTimers();
    const context = { newPage: jest.fn().mockReturnValue(new Promise(() => {})), close: jest.fn().mockReturnValue(new Promise(() => {})) };
    const browser = Object.assign(new EventEmitter(), { connected: true, createBrowserContext: jest.fn().mockResolvedValue(context) });
    const service = { browser, activeJsonQueries: new Set() };
    let outcome = 'pending';
    const pending = Reflect.apply(CrawlerService.prototype['crawlJsonFlightsByDate'], service, ['北京首都', '2026-12-16', ['666权益卡航班']])
      .catch((error: Error) => { outcome = error.message; });
    await jest.advanceTimersByTimeAsync(120000);
    expect(context.close).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    await pending;
    expect(outcome).toBe('schedule_query_timeout');
    expect(service.activeJsonQueries.size).toBe(0);
    expect(browser.listenerCount('disconnected')).toBe(0);
  });
  it('reports a sanitized browser disconnect instead of an airline failure', async () => {
    jest.useFakeTimers();
    const context = { newPage: jest.fn().mockReturnValue(new Promise(() => {})), close: jest.fn().mockResolvedValue(undefined) };
    const browser = Object.assign(new EventEmitter(), { connected: true, createBrowserContext: jest.fn().mockResolvedValue(context) });
    const service = { browser, activeJsonQueries: new Set() };
    const pending = Reflect.apply(CrawlerService.prototype['crawlJsonFlightsByDate'], service, ['北京首都', '2026-12-16', ['666权益卡航班']]);
    let outcome = 'pending';
    void pending.then(() => { outcome = 'resolved'; }, (error: Error) => { outcome = error.message; });
    browser.connected = false;
    browser.emit('disconnected');
    await jest.advanceTimersByTimeAsync(0);
    expect(outcome).toBe('schedule_browser_disconnected');
  });
  it('reuses a warm JSON context on success and discards it after failure', async () => {
    const page = { close: jest.fn().mockResolvedValue(undefined), isClosed: () => false };
    const context = { newPage: jest.fn().mockResolvedValue(page), close: jest.fn().mockResolvedValue(undefined) };
    const browser = Object.assign(new EventEmitter(), { connected: true, createBrowserContext: jest.fn().mockResolvedValue(context) });
    const service = { browser, activeJsonQueries: new Set() };
    const query = jest.spyOn(json, 'querySchedulePage');
    const run = () => Reflect.apply(CrawlerService.prototype['crawlJsonFlightsByDate'], service, ['北京首都', '2026-12-16', ['666权益卡航班']]);
    query.mockResolvedValue([]);
    await expect(run()).resolves.toEqual([]);
    await expect(run()).resolves.toEqual([]);
    expect(browser.createBrowserContext).toHaveBeenCalledTimes(1);
    expect(context.newPage).toHaveBeenCalledTimes(1);
    expect(context.close).not.toHaveBeenCalled();
    expect(query.mock.calls[1][5]).toBe(query.mock.calls[0][5]);
    query.mockRejectedValueOnce(new Error('private signed URL'));
    await expect(run()).rejects.toThrow(/^schedule_query_failed$/);
    expect(context.close).toHaveBeenCalledTimes(1);
    const nextPage = { close: jest.fn().mockResolvedValue(undefined), isClosed: () => false };
    const nextContext = { newPage: jest.fn().mockResolvedValue(nextPage), close: jest.fn().mockResolvedValue(undefined) };
    browser.createBrowserContext.mockResolvedValueOnce(nextContext);
    query.mockResolvedValueOnce([]);
    await expect(run()).resolves.toEqual([]);
    expect(browser.createBrowserContext).toHaveBeenCalledTimes(2);
    expect(nextContext.newPage).toHaveBeenCalledTimes(1);
    expect(service.activeJsonQueries.size).toBe(0);
  });
  it('treats a Puppeteer protocol timeout as a retryable query timeout', async () => {
    const page = { close: jest.fn().mockResolvedValue(undefined), isClosed: () => false };
    const context = { newPage: jest.fn().mockResolvedValue(page), close: jest.fn().mockResolvedValue(undefined) };
    const browser = Object.assign(new EventEmitter(), { connected: true, createBrowserContext: jest.fn().mockResolvedValue(context) });
    const service = { browser, activeJsonQueries: new Set() };
    const error = new Error("Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting");
    error.name = 'ProtocolError';
    jest.spyOn(json, 'querySchedulePage').mockRejectedValueOnce(error);
    await expect(Reflect.apply(CrawlerService.prototype['crawlJsonFlightsByDate'], service, ['北京首都', '2026-12-16', ['666权益卡航班']]))
      .rejects.toMatchObject({ message: 'schedule_query_timeout', code: 'schedule_query_timeout' });
    expect(context.close).toHaveBeenCalledTimes(1);
  });
  it('keeps pooled sessions separate across concurrent date-task browsers', async () => {
    const makeBrowser = () => {
      const page = { close: jest.fn().mockResolvedValue(undefined), isClosed: () => false };
      const context = { newPage: jest.fn().mockResolvedValue(page), close: jest.fn().mockResolvedValue(undefined) };
      return Object.assign(new EventEmitter(), { connected: true, context, createBrowserContext: jest.fn().mockResolvedValue(context) });
    };
    const first = makeBrowser();
    const second = makeBrowser();
    const service = { browser: first, activeJsonQueries: new Set() };
    const query = jest.spyOn(json, 'querySchedulePage').mockResolvedValue([]);
    const run = (browser: any) => Reflect.apply(CrawlerService.prototype['crawlJsonFlightsByDate'], service, ['北京首都', '2026-12-16', ['666权益卡航班'], browser]);
    await expect(run(first)).resolves.toEqual([]);
    await expect(run(second)).resolves.toEqual([]);
    await expect(run(first)).resolves.toEqual([]);
    await expect(run(second)).resolves.toEqual([]);
    expect(first.createBrowserContext).toHaveBeenCalledTimes(1);
    expect(second.createBrowserContext).toHaveBeenCalledTimes(1);
    expect(first.context.close).not.toHaveBeenCalled();
    expect(second.context.close).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(4);
  });
  it('preserves the completed query failure when cleanup disconnects the browser', async () => {
    const browser = Object.assign(new EventEmitter(), { connected: true, createBrowserContext: jest.fn() });
    const context = {
      newPage: jest.fn().mockResolvedValue({}),
      close: jest.fn().mockImplementation(async () => { browser.connected = false; browser.emit('disconnected'); }),
    };
    browser.createBrowserContext.mockResolvedValue(context);
    const service = { browser, activeJsonQueries: new Set() };
    jest.spyOn(json, 'querySchedulePage').mockRejectedValue(new Error('http_failure'));
    await expect(Reflect.apply(CrawlerService.prototype['crawlJsonFlightsByDate'], service, ['北京首都', '2026-12-16', ['666权益卡航班']]))
      .rejects.toThrow(/^schedule_query_failed$/);
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(service.activeJsonQueries.size).toBe(0);
  });
});

describe('daily browser recovery', () => {
  const original = process.env.CRAWLER_STRATEGY;
  afterEach(() => {
    jest.useRealTimers(); jest.clearAllMocks();
    if (original === undefined) delete process.env.CRAWLER_STRATEGY;
    else process.env.CRAWLER_STRATEGY = original;
  });
  it.each([
    ['dom', 'schedule_browser_disconnected'], ['json', 'schedule_browser_disconnected'],
    ['dom', 'schedule_query_failed'], ['json', 'schedule_query_failed'],
  ])('retries local browser crashes, never airline rejection: %s / %s', async (strategy, errorCode) => {
    process.env.CRAWLER_STRATEGY = strategy;
    jest.useFakeTimers();
    const oldBrowser = { connected: true, close: jest.fn().mockResolvedValue(undefined) };
    const newBrowser = { connected: true, close: jest.fn().mockResolvedValue(undefined) };
    const launch = jest.mocked(puppeteer.launch).mockReset().mockResolvedValueOnce(oldBrowser as any).mockResolvedValue(newBrowser as any);
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const service = {
      logger, stopRequested: false,
      createCrawlerLog: jest.fn().mockResolvedValue({ id: 1 }), updateCrawlerLog: jest.fn(), completeCrawlerLog: jest.fn(),
      flightService: { replaceFlightsByOriginAndDate: jest.fn().mockResolvedValue({ deleted: 0, saved: 0 }) },
      crawlSinglePageWithBrowser: jest.fn().mockImplementation((browser: unknown) => browser === oldBrowser ? Promise.reject(new Error(errorCode)) : Promise.resolve([])),
    };
    const pending = Reflect.apply(CrawlerService.prototype['executeDailyTask'], service, ['2026-12-16', ['北京首都', '深圳', '上海浦东'], 1]);
    await jest.advanceTimersByTimeAsync(2000);
    const result = await pending;
    expect(launch.mock.calls[0][0]).toMatchObject({ protocolTimeout: 180000 });
    if (errorCode === 'schedule_browser_disconnected') {
      expect(launch).toHaveBeenCalledTimes(2);
      expect(service.crawlSinglePageWithBrowser).toHaveBeenCalledTimes(6);
      expect(service.flightService.replaceFlightsByOriginAndDate).toHaveBeenCalledTimes(3);
      expect(service.flightService.replaceFlightsByOriginAndDate).toHaveBeenCalledWith(expect.any(String), '2026-12-16', [], { deduplicate: strategy === 'dom' });
      expect(result.success).toBe(true);
    } else {
      expect(launch).toHaveBeenCalledTimes(1);
      expect(service.crawlSinglePageWithBrowser).toHaveBeenCalledTimes(3);
      expect(service.flightService.replaceFlightsByOriginAndDate).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
    }
  });
  it.each(['dom', 'json'])('passes the same persistence policy through airport discovery: %s', async strategy => {
    process.env.CRAWLER_STRATEGY = strategy;
    const browser = { close: jest.fn().mockResolvedValue(undefined) };
    jest.mocked(puppeteer.launch).mockReset().mockResolvedValue(browser as any);
    const service = {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() }, stopRequested: false,
      crawlSinglePageWithBrowser: jest.fn().mockResolvedValue([]), completeCrawlerLog: jest.fn(),
      flightService: { replaceFlightsByOriginAndDate: jest.fn().mockResolvedValue({ deleted: 0, saved: 0 }), getEnabledOriginAirports: jest.fn().mockResolvedValue(['北京首都']) },
    };
    await Reflect.apply(CrawlerService.prototype['executeDiscoverAirportsBackground'], service, [1, 1, ['北京首都'], ['2026-12-16'], {}]);
    expect(service.flightService.replaceFlightsByOriginAndDate).toHaveBeenCalledWith('北京首都', '2026-12-16', [], { deduplicate: strategy === 'dom' });
    expect(browser.close).toHaveBeenCalledTimes(1);
  });
});

describe('crawler delays without deprecated browser APIs', () => {
  it.each([
    { scale: 0.5, milliseconds: 300, minimum: 140 },
    { scale: 0.01, milliseconds: 10, minimum: 90 },
  ])('preserves scaling and the 100ms floor for $milliseconds ms at $scale', async ({ scale, milliseconds, minimum }) => {
    const started = performance.now();
    await expect(Reflect.apply(CrawlerService.prototype['pause'], { waitScale: scale }, [milliseconds])).resolves.toBeUndefined();
    expect(performance.now() - started).toBeGreaterThanOrEqual(minimum);
  });
});

describe('boot cache warmup scheduling', () => {
  const originalCi = process.env.CRAWLER_CI_SOCKET;
  const originalDelay = process.env.BOOT_CACHE_WARMUP_DELAY_MS;
  afterEach(() => {
    jest.useRealTimers();
    if (originalCi === undefined) delete process.env.CRAWLER_CI_SOCKET;
    else process.env.CRAWLER_CI_SOCKET = originalCi;
    if (originalDelay === undefined) delete process.env.BOOT_CACHE_WARMUP_DELAY_MS;
    else process.env.BOOT_CACHE_WARMUP_DELAY_MS = originalDelay;
  });

  const schedule = (service: any) => Reflect.apply(CrawlerService.prototype['scheduleBootWarmup'], service, []);

  it('skips the warmup in the CI crawl context', () => {
    process.env.CRAWLER_CI_SOCKET = 'socket';
    const service = { logger: { log: jest.fn(), warn: jest.fn() }, scheduledRefreshDestinationCache: jest.fn() };
    schedule(service);
    expect(service.logger.log).not.toHaveBeenCalled();
    expect(service.scheduledRefreshDestinationCache).not.toHaveBeenCalled();
  });

  it.each(['0', '-1', 'not-a-number'])('skips the warmup for an invalid delay %s', delay => {
    delete process.env.CRAWLER_CI_SOCKET;
    process.env.BOOT_CACHE_WARMUP_DELAY_MS = delay;
    const service = { logger: { log: jest.fn(), warn: jest.fn() }, scheduledRefreshDestinationCache: jest.fn() };
    schedule(service);
    expect(service.logger.log).not.toHaveBeenCalled();
  });

  it('runs exactly one sweep after the configured delay', async () => {
    delete process.env.CRAWLER_CI_SOCKET;
    process.env.BOOT_CACHE_WARMUP_DELAY_MS = '60000';
    jest.useFakeTimers();
    const sweep = jest.fn().mockResolvedValue(undefined);
    const service = { logger: { log: jest.fn(), warn: jest.fn() }, scheduledRefreshDestinationCache: sweep };
    schedule(service);
    expect(service.logger.log).toHaveBeenCalledWith('⏳ 启动缓存预热已排程（60000ms 后开始，一次）');
    expect(sweep).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(60000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it('logs a warning instead of crashing when the scheduled sweep rejects', async () => {
    delete process.env.CRAWLER_CI_SOCKET;
    process.env.BOOT_CACHE_WARMUP_DELAY_MS = '1000';
    jest.useFakeTimers();
    const warn = jest.fn();
    const service = {
      logger: { log: jest.fn(), warn },
      scheduledRefreshDestinationCache: jest.fn().mockRejectedValue(new Error('boom')),
    };
    schedule(service);
    await jest.advanceTimersByTimeAsync(1000);
    expect(warn).toHaveBeenCalledWith('启动缓存预热失败: boom');
  });
});

describe('destination cache sweep stays serial and shares one flight load', () => {
  const makeService = () => {
    const flights = [{ flightNo: 'HU1', origin: '北京首都', destination: '深圳' }];
    return {
      destinationCacheRefreshRunning: false,
      logger: { log: jest.fn(), warn: jest.fn() },
      flightService: {
        getAvailableCities: jest.fn().mockResolvedValue({ cityList: ['北京首都', '上海浦东', '广州'], minDate: '2026-01-01', maxDate: '2026-02-01' }),
        queryAllFlightsInRange: jest.fn().mockResolvedValue(flights),
        listQueryCache: jest.fn().mockResolvedValue({ list: [] }),
        deleteCacheByKeys: jest.fn().mockResolvedValue({ deletedCount: 0 }),
        queryDestinations: jest.fn().mockResolvedValue(undefined),
      },
      routeService: {
        clearTransferCacheByOrigin: jest.fn().mockResolvedValue(undefined),
        discoverTransferDestinations: jest.fn().mockResolvedValue(undefined),
      },
    };
  };
  const invoke = (service: any, range?: any) =>
    Reflect.apply(CrawlerService.prototype['scheduledRefreshDestinationCache'], service, range ? [range] : []);

  it('loads the date-range flights once and shares them across every city', async () => {
    const service = makeService();
    await invoke(service, { startDate: '2026-01-01', endDate: '2026-02-01', cities: ['北京首都', '上海浦东', '广州'] });
    expect(service.flightService.queryAllFlightsInRange).toHaveBeenCalledTimes(1);
    expect(service.flightService.queryAllFlightsInRange).toHaveBeenCalledWith('2026-01-01', '2026-02-01');
    expect(service.routeService.discoverTransferDestinations).toHaveBeenCalledTimes(3);
    const shared = await service.flightService.queryAllFlightsInRange.mock.results[0].value;
    for (const call of service.routeService.discoverTransferDestinations.mock.calls) {
      expect(call[0].preloadedFlights).toBe(shared);
    }
    expect(service.destinationCacheRefreshRunning).toBe(false);
  });

  it('skips a duplicate sweep while one is running', async () => {
    const service = makeService();
    service.destinationCacheRefreshRunning = true;
    await invoke(service, { startDate: '2026-01-01', endDate: '2026-02-01', cities: ['北京首都'] });
    expect(service.flightService.getAvailableCities).not.toHaveBeenCalled();
    expect(service.flightService.queryAllFlightsInRange).not.toHaveBeenCalled();
    expect(service.logger.log).toHaveBeenCalledWith('⏭️ 定时缓存刷新已在运行中，跳过重复触发');
  });

  it('continues through a failing city and clears the guard afterwards', async () => {
    const service = makeService();
    service.flightService.queryDestinations
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('db locked'))
      .mockResolvedValueOnce(undefined);
    await invoke(service, { startDate: '2026-01-01', endDate: '2026-02-01', cities: ['北京首都', '上海浦东', '广州'] });
    expect(service.flightService.queryDestinations).toHaveBeenCalledTimes(3);
    // The failed city aborts before transfer discovery, so only the two healthy cities reach it.
    expect(service.routeService.discoverTransferDestinations).toHaveBeenCalledTimes(2);
    expect(service.logger.warn).toHaveBeenCalledWith('⚠️ 上海浦东 缓存刷新失败: db locked');
    expect(service.destinationCacheRefreshRunning).toBe(false);
  });
});
