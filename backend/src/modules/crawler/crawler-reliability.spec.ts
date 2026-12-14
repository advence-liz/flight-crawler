import { CrawlerService } from './crawler.service';
import { CrawlerTaskStatus } from './entities/crawler-log.entity';
import * as puppeteer from 'puppeteer';
import { ScheduleError } from './hnair-json';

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
