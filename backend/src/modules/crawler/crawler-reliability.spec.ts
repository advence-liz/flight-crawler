import { EventEmitter } from 'node:events';
import { CrawlerService } from './crawler.service';
import { CrawlerTaskStatus } from './entities/crawler-log.entity';
import * as puppeteer from 'puppeteer';
import { ScheduleError } from './hnair-json';
import * as json from './hnair-json';

jest.mock('puppeteer', () => ({ launch: jest.fn() }));

function fixture(): any {
  const service = Object.create(CrawlerService.prototype);
  Object.assign(service, {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    activeJsonQueries: new Set(), stopRequested: false, isCrawlerRunning: false,
    flightService: { getEnabledOriginAirports: jest.fn().mockResolvedValue([]) },
    crawlerLogRepository: { findOne: jest.fn(), update: jest.fn() },
    initializeDiscoverAirports: jest.fn().mockResolvedValue({ success: true, taskId: 11 }),
    initializeRefreshFlightsByDateRange: jest.fn().mockResolvedValue({ success: true, executionResult: { totalCount: 3 } }),
  });
  return service;
}

describe('cold initialization waits for actual discovery completion', () => {
  afterEach(() => jest.useRealTimers());
  it('does not refresh before the discovery log is successful', async () => {
    jest.useFakeTimers();
    const service = fixture();
    service.crawlerLogRepository.findOne.mockResolvedValueOnce({ status: CrawlerTaskStatus.RUNNING })
      .mockResolvedValue({ status: CrawlerTaskStatus.SUCCESS });
    const pending = service.triggerCrawl();
    await jest.advanceTimersByTimeAsync(0);
    expect(service.initializeRefreshFlightsByDateRange).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toEqual({ success: true, count: 3 });
  });
  it.each([CrawlerTaskStatus.FAILED, undefined])('never refreshes after failed or missing discovery: %s', async status => {
    const service = fixture();
    service.crawlerLogRepository.findOne.mockResolvedValue(status ? { status } : null);
    await expect(service.triggerCrawl()).resolves.toEqual({ success: false, count: 0 });
    expect(service.initializeRefreshFlightsByDateRange).not.toHaveBeenCalled();
  });
  it('bounds waiting and stops discovery on timeout', async () => {
    jest.useFakeTimers();
    const service = fixture();
    service.crawlerLogRepository.findOne.mockResolvedValue({ status: CrawlerTaskStatus.RUNNING });
    const pending = service.triggerCrawl();
    await jest.advanceTimersByTimeAsync(300001);
    await expect(pending).resolves.toEqual({ success: false, count: 0 });
    expect(service.stopRequested).toBe(true);
    expect(service.initializeRefreshFlightsByDateRange).not.toHaveBeenCalled();
  });
});

describe('stopping cannot admit a new task before workers drain', () => {
  it('retains task ownership and aborts JSON work', async () => {
    const service = fixture();
    service.isCrawlerRunning = true;
    service.runningTaskId = 7;
    const controller = new AbortController();
    service.activeJsonQueries.add(controller);
    await service.forceStop();
    expect(controller.signal.aborted).toBe(true);
    expect(service.isCrawlerRunning).toBe(true);
    expect(service.runningTaskId).toBe(7);
  });
});

describe('JSON daily tasks preserve complete coverage and bounded retries', () => {
  const original = process.env.CRAWLER_STRATEGY;
  beforeEach(() => { process.env.CRAWLER_STRATEGY = 'json'; });
  afterEach(() => {
    jest.clearAllMocks();
    if (original === undefined) delete process.env.CRAWLER_STRATEGY;
    else process.env.CRAWLER_STRATEGY = original;
  });
  function daily(): any {
    const service = fixture();
    service.createCrawlerLog = jest.fn().mockResolvedValue({ id: 1 });
    service.updateCrawlerLog = jest.fn();
    service.completeCrawlerLog = jest.fn();
    service.flightService.replaceFlightsByOriginAndDate = jest.fn().mockResolvedValue({ deleted: 0, saved: 0 });
    jest.mocked(puppeteer.launch).mockResolvedValue({ connected: true, close: jest.fn().mockResolvedValue(undefined) } as any);
    return service;
  }
  it.each(['schedule_upstream_rejected', 'schedule_query_failed'])('never retries %s or writes failed data', async code => {
    const service = daily();
    service.crawlSinglePageWithBrowser = jest.fn().mockRejectedValue(new ScheduleError(code, code));
    const result = await service.executeDailyTask('2026-12-16', ['北京首都', '深圳', '大连', '伊犁伊宁', '广州', '海口'], 1);
    expect(result.success).toBe(false);
    expect(service.flightService.replaceFlightsByOriginAndDate).not.toHaveBeenCalled();
    expect(service.crawlSinglePageWithBrowser).toHaveBeenCalledTimes(code === 'schedule_upstream_rejected' ? 4 : 6);
    if (code === 'schedule_upstream_rejected') expect(result.originResults[4].status).toBe('unqueried');
    expect(result.originResults[0].errorCode).toBe(code);
  });
  it.each(['schedule_network_failure', 'schedule_http_transient', 'schedule_query_timeout'])('retries %s once, without retrying other airports', async code => {
    const service = daily();
    service.crawlSinglePageWithBrowser = jest.fn().mockRejectedValueOnce(new ScheduleError(code, code)).mockResolvedValue([]);
    const result = await service.executeDailyTask('2026-12-16', ['北京首都', '深圳'], 1);
    expect(result.success).toBe(true);
    expect(result.originResults.map((row: any) => row.attempts)).toEqual([2, 1]);
    expect(service.crawlSinglePageWithBrowser).toHaveBeenCalledTimes(3);
    expect(service.flightService.replaceFlightsByOriginAndDate).toHaveBeenCalledTimes(2);
  });
  it('marks partial success as incomplete and retains the failed airport', async () => {
    const service = daily();
    service.crawlSinglePageWithBrowser = jest.fn().mockResolvedValueOnce([]).mockRejectedValue(new ScheduleError('invalid_flight', 'schedule_query_failed'));
    const result = await service.executeDailyTask('2026-12-16', ['北京首都', '深圳'], 1);
    expect(result).toMatchObject({ success: false, fullySucceeded: false });
    expect(result.originResults.map((row: any) => row.status)).toEqual(['empty', 'failed']);
    expect(service.flightService.replaceFlightsByOriginAndDate).toHaveBeenCalledTimes(1);
  });
});

describe('JSON error classification, sanitized diagnostics and recovery', () => {
  const original = process.env.CRAWLER_STRATEGY;
  beforeEach(() => { process.env.CRAWLER_STRATEGY = 'json'; });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    jest.useRealTimers();
    if (original === undefined) delete process.env.CRAWLER_STRATEGY;
    else process.env.CRAWLER_STRATEGY = original;
  });
  function daily(): any {
    const service = fixture();
    service.createCrawlerLog = jest.fn().mockResolvedValue({ id: 1 });
    service.updateCrawlerLog = jest.fn();
    service.completeCrawlerLog = jest.fn();
    service.flightService.replaceFlightsByOriginAndDate = jest.fn().mockResolvedValue({ deleted: 0, saved: 0 });
    jest.mocked(puppeteer.launch).mockReset().mockResolvedValue({ connected: true, isConnected: () => true, close: jest.fn().mockResolvedValue(undefined) } as any);
    return service;
  }
  const persistedRows = (service: any) => service.updateCrawlerLog.mock.calls
    .map(([, data]: [number, { details?: string }]) => {
      try { return data.details ? JSON.parse(data.details).originResults : undefined; } catch { return undefined; }
    }).filter(Boolean);

  it.each([
    'invalid_schema', 'invalid_flight', 'unavailable_date', 'missing_card',
    'missing_airport_option', 'missing_airport_options', 'ambiguous_airport_option',
    'invalid_json', 'schedule_upstream_rejected',
  ])('does not retry deterministic/upstream error %s and persists its errorCode before logging', async code => {
    const service = daily();
    service.crawlSinglePageWithBrowser = jest.fn().mockRejectedValue(new Error(code));
    const result = await service.executeDailyTask('2026-12-16', ['北京首都'], 1);
    expect(result.success).toBe(false);
    expect(result.originResults[0]).toMatchObject({ status: 'failed', attempts: 1, errorCode: code });
    expect(service.crawlSinglePageWithBrowser).toHaveBeenCalledTimes(1);
    expect(service.flightService.replaceFlightsByOriginAndDate).not.toHaveBeenCalled();
    expect(persistedRows(service).some((rows: any[]) => rows.some((row: any) => row.status === 'failed' && row.errorCode === code))).toBe(true);
  });

  it.each(['page_closed', 'page_error', 'trigger_failure', 'ambiguous_query'])('retries local transient error %s once and records the first failure code', async code => {
    jest.useFakeTimers();
    const service = daily();
    service.crawlSinglePageWithBrowser = jest.fn().mockRejectedValueOnce(new Error(code)).mockResolvedValue([]);
    const pending = service.executeDailyTask('2026-12-16', ['北京首都'], 1);
    await jest.advanceTimersByTimeAsync(2100);
    const result = await pending;
    expect(result.success).toBe(true);
    expect(result.originResults[0]).toMatchObject({ status: 'empty', attempts: 2 });
    expect(result.originResults[0].errorCode).toBeUndefined();
    expect(service.crawlSinglePageWithBrowser).toHaveBeenCalledTimes(2);
    expect(persistedRows(service).some((rows: any[]) => rows.some((row: any) => row.status === 'failed' && row.errorCode === code))).toBe(true);
    expect(service.flightService.replaceFlightsByOriginAndDate).toHaveBeenCalledTimes(1);
  });

  it('rebuilds a fresh browser context after a transient page error and closes the failed context', async () => {
    jest.useFakeTimers();
    const contexts: any[] = [];
    const browser = Object.assign(new EventEmitter(), {
      connected: true, isConnected: () => true,
      createBrowserContext: jest.fn(async () => {
        const context = { newPage: jest.fn().mockResolvedValue({}), close: jest.fn().mockResolvedValue(undefined) };
        contexts.push(context); return context;
      }),
      close: jest.fn().mockResolvedValue(undefined),
    });
    const service = daily();
    jest.mocked(puppeteer.launch).mockResolvedValue(browser as any);
    const query = jest.spyOn(json, 'querySchedulePage');
    query.mockRejectedValueOnce(new Error('page_closed')).mockResolvedValueOnce([]);
    const pending = service.executeDailyTask('2026-12-16', ['北京首都'], 1);
    await jest.advanceTimersByTimeAsync(3200);
    const result = await pending;
    expect(result.success).toBe(true);
    expect(result.originResults[0]).toMatchObject({ status: 'empty', attempts: 2 });
    expect(contexts).toHaveLength(2);
    expect(contexts.every(context => context.close.mock.calls.length === 1)).toBe(true);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('keeps a deterministic parse failure non-retried in the real JSON wrapper', async () => {
    const contexts: any[] = [];
    const browser = Object.assign(new EventEmitter(), {
      connected: true, isConnected: () => true,
      createBrowserContext: jest.fn(async () => {
        const context = { newPage: jest.fn().mockResolvedValue({}), close: jest.fn().mockResolvedValue(undefined) };
        contexts.push(context); return context;
      }),
      close: jest.fn().mockResolvedValue(undefined),
    });
    const service = daily();
    jest.mocked(puppeteer.launch).mockResolvedValue(browser as any);
    jest.spyOn(json, 'querySchedulePage').mockRejectedValue(new Error('invalid_flight'));
    const result = await service.executeDailyTask('2026-12-16', ['北京首都'], 1);
    expect(result.success).toBe(false);
    expect(result.originResults[0]).toMatchObject({ status: 'failed', attempts: 1, errorCode: 'invalid_flight' });
    expect(contexts).toHaveLength(1);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    expect(service.flightService.replaceFlightsByOriginAndDate).not.toHaveBeenCalled();
  });

  it('does not reject a completed day when browser cleanup throws, and logs a sanitized cleanup failure', async () => {
    const service = daily();
    const secretUrl = 'https://private.example.invalid/path?token=super-secret-value';
    jest.mocked(puppeteer.launch).mockResolvedValue({
      connected: true, isConnected: () => true,
      close: jest.fn(() => { throw new Error(`Cookie=session-secret Authorization=Bearer abc123 ${secretUrl}`); }),
    } as any);
    service.crawlSinglePageWithBrowser = jest.fn().mockResolvedValue([]);
    const result = await service.executeDailyTask('2026-12-16', ['北京首都'], 1);
    expect(result.success).toBe(true);
    expect(result.originResults[0]).toMatchObject({ status: 'empty', attempts: 1 });
    expect(service.completeCrawlerLog).toHaveBeenCalledWith(1, true, expect.objectContaining({ airportCount: 1 }));
    const logged = [...service.logger.warn.mock.calls, ...service.logger.error.mock.calls, ...service.logger.log.mock.calls]
      .flat().map(String).join('\n');
    expect(logged).not.toContain('super-secret-value');
    expect(logged).not.toContain('session-secret');
    expect(logged).not.toContain('abc123');
    expect(logged).not.toContain('https://private.example.invalid');
  });
});
