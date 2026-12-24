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
  const envKeys = ['CRAWLER_CI_SOCKET', 'BOOT_CACHE_WARMUP_DELAY_MS'] as const;
  const originalEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  const makeService = () => ({
    logger: { log: jest.fn(), warn: jest.fn() },
    scheduledRefreshDestinationCache: jest.fn().mockResolvedValue(undefined),
  });

  beforeEach(() => {
    jest.useFakeTimers();
    envKeys.forEach(k => delete process.env[k]);
  });
  afterEach(() => {
    envKeys.forEach(k => {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    });
    jest.useRealTimers();
  });

  it('skips scheduling in the crawler CI context (cache is cleared right after)', () => {
    process.env.CRAWLER_CI_SOCKET = '/tmp/crawler.sock';
    const service = makeService();
    Reflect.apply(CrawlerService.prototype['scheduleBootWarmup'], service, []);
    jest.runAllTimers();
    expect(service.scheduledRefreshDestinationCache).not.toHaveBeenCalled();
  });

  it('skips scheduling when the delay is zero or negative', () => {
    process.env.BOOT_CACHE_WARMUP_DELAY_MS = '0';
    const service = makeService();
    Reflect.apply(CrawlerService.prototype['scheduleBootWarmup'], service, []);
    jest.runAllTimers();
    expect(service.scheduledRefreshDestinationCache).not.toHaveBeenCalled();
  });

  it('warms the cache once, after the boot delay', () => {
    process.env.BOOT_CACHE_WARMUP_DELAY_MS = '5000';
    const service = makeService();
    Reflect.apply(CrawlerService.prototype['scheduleBootWarmup'], service, []);
    expect(service.scheduledRefreshDestinationCache).not.toHaveBeenCalled();
    jest.advanceTimersByTime(5000);
    expect(service.scheduledRefreshDestinationCache).toHaveBeenCalledTimes(1);
  });
});
