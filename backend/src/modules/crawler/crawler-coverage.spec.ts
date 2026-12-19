import { CrawlerService } from './crawler.service';
import { summarizeCoverage } from './crawler-coverage';

jest.mock('puppeteer', () => ({
  launch: jest.fn(async () => ({ close: jest.fn(async () => {}) })),
}));

const dates = [2, 3].map(offset => new Date(Date.now() + 8 * 3600000 + offset * 86400000).toISOString().slice(0, 10));
function fixture() {
  const service: any = Object.create(CrawlerService.prototype);
  const enabled = new Set(['广州']);
  let logId = 0;
  service.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  service.activeJsonQueries = new Set();
  service.stopRequested = false;
  service.isCrawlerRunning = false;
  service.flightService = {
    getEnabledOriginAirports: jest.fn(async () => [...enabled]),
    deleteFlightsByOriginAndDate: jest.fn(async () => 0),
    saveFlights: jest.fn(async () => {}),
  };
  service.flightService.replaceFlightsByOriginAndDate = jest.fn(async (origin: string, date: string, flights: any[]) => {
    const deleted = await service.flightService.deleteFlightsByOriginAndDate(origin, date);
    if (flights.length) await service.flightService.saveFlights(flights);
    return { deleted, saved: flights.length };
  });
  service.crawlerLogRepository = { update: jest.fn(async () => ({ affected: 1 })) };
  service.createCrawlerLog = jest.fn(async () => ({ id: ++logId }));
  service.updateCrawlerLog = jest.fn(async () => {});
  service.completeCrawlerLog = jest.fn(async () => {});
  service.clearPlanCaches = jest.fn(async () => {});
  service.crawlSinglePageWithBrowser = jest.fn(async (_browser, airport, date) => {
    if (airport === '广州' && date === dates[1]) enabled.add('宁波');
    return [{ origin: airport, destination: '深圳' }];
  });
  return { service, enabled };
}

async function refresh(service: any, background = false) {
  const options = { startDate: dates[0], endDate: dates[1] };
  if (!background) return service.initializeRefreshFlightsByDateRange(options);
  let done!: () => void;
  const finished = new Promise<void>(resolve => { done = resolve; });
  const original = service.executeRefreshFlightsBackground.bind(service);
  service.executeRefreshFlightsBackground = async (...args: any[]) => {
    try { await original(...args); } finally { done(); }
  };
  const result = await service.initializeRefreshFlightsByDateRange({ ...options, async: true });
  await finished;
  return result;
}

function calls(service: any): string[] {
  return service.crawlSinglePageWithBrowser.mock.calls.map(([, airport, date]: [unknown, string, string]) => `${airport}@${date}`).sort();
}

it.each([false, true])('covers late-discovered origins on ALL dates without repeating initial work (background=%s)', async background => {
  const { service } = fixture();
  const result = await refresh(service, background);
  expect(calls(service)).toEqual([`宁波@${dates[0]}`, `宁波@${dates[1]}`, `广州@${dates[0]}`, `广州@${dates[1]}`].sort());
  expect(result.executionPlan.airportList).toEqual(['广州', '宁波']);
  expect(result.executionPlan.totalTasks).toBe(4);
  expect(result.executionPlan.taskList).toHaveLength(4);
  const parent = service.completeCrawlerLog.mock.calls.find(([id]: [number]) => id === 1);
  expect(parent[1]).toBe(true);
  expect(parent[2].flightCount).toBe(4);
  expect(parent[2].airportCount).toBe(2);
  expect(parent[2].details.taskResults).toHaveLength(4);
  expect(service.clearPlanCaches).toHaveBeenCalledTimes(1);
  expect(service.isCrawlerRunning).toBe(false);
});

it('follows destinations discovered in compensation rounds to a fixed point', async () => {
  const { service, enabled } = fixture();
  service.flightService.saveFlights.mockImplementation(async (flights: Array<{ origin: string }>) => {
    if (flights[0].origin === '宁波') enabled.add('南通');
  });
  await refresh(service);
  expect(calls(service)).toHaveLength(6);
  expect(new Set(calls(service)).size).toBe(6);
  expect(calls(service)).toContain(`南通@${dates[0]}`);
  expect(calls(service)).toContain(`南通@${dates[1]}`);
});

it('keeps old records on compensation failures and does not publish a falsely successful parent', async () => {
  const { service } = fixture();
  service.crawlSinglePageWithBrowser.mockImplementation(async (_browser: unknown, airport: string) => {
    if (airport === '宁波') throw new Error('source unavailable');
    return [{ origin: airport }];
  });
  service.flightService.saveFlights.mockImplementation(async () => {
    service.flightService.getEnabledOriginAirports.mockResolvedValue(['广州', '宁波']);
  });
  const result = await refresh(service);
  expect(result.success).toBe(false);
  expect(service.flightService.deleteFlightsByOriginAndDate.mock.calls.some(([airport]: [string]) => airport === '宁波')).toBe(false);
  expect(service.completeCrawlerLog.mock.calls.find(([id]: [number]) => id === 1)[1]).toBe(false);
});

it('bounds recursive discovery and reports incomplete coverage instead of success', async () => {
  const { service, enabled } = fixture();
  service.crawlSinglePageWithBrowser.mockImplementation(async (_browser: unknown, airport: string) => {
    enabled.add(`机场${enabled.size}`);
    return [{ origin: airport }];
  });
  const result = await refresh(service);
  expect(calls(service).length).toBeLessThanOrEqual(256 * dates.length);
  expect(result.executionPlan.totalTasks).toBeLessThanOrEqual(5 * dates.length);
  expect(result.success).toBe(false);
  expect(service.completeCrawlerLog.mock.calls.find(([id]: [number]) => id === 1)[2].details.coverageComplete).toBe(false);
});

it.each([false, true])('does not start compensation after cancellation (background=%s)', async background => {
  const { service, enabled } = fixture();
  service.crawlSinglePageWithBrowser.mockImplementation(async () => {
    enabled.add('宁波');
    service.stopRequested = true;
    return [];
  });
  await refresh(service, background);
  expect(calls(service).some(call => call.startsWith('宁波@'))).toBe(false);
  expect(service.completeCrawlerLog.mock.calls.find(([id]: [number]) => id === 1)[1]).toBe(false);
  expect(service.isCrawlerRunning).toBe(false);
});

it('treats a successful empty response as coverage and replaces old data', async () => {
  const { service } = fixture();
  service.crawlSinglePageWithBrowser.mockResolvedValue([]);
  const result = await refresh(service);
  expect(result.success).toBe(true);
  expect(service.flightService.deleteFlightsByOriginAndDate).toHaveBeenCalledTimes(2);
  expect(service.flightService.saveFlights).not.toHaveBeenCalled();
});

it('deduplicates enabled origins before starting daily work', async () => {
  const { service } = fixture();
  service.flightService.getEnabledOriginAirports.mockResolvedValue(['广州', '广州']);
  service.crawlSinglePageWithBrowser.mockResolvedValue([]);
  await refresh(service);
  expect(calls(service)).toEqual([`广州@${dates[0]}`, `广州@${dates[1]}`]);
});

it('completes a cancelled PENDING log with no startTime and zero duration', async () => {
  const { service } = fixture();
  service.crawlerLogRepository.findOne = jest.fn(async () => ({ id: 9, startTime: null }));
  await CrawlerService.prototype['completeCrawlerLog'].call(service, 9, false, { errorMessage: '任务被停止，未执行' });
  expect(service.crawlerLogRepository.update).toHaveBeenCalledWith(9, expect.objectContaining({ status: 'failed', duration: 0 }));
});

it.each([false, true])('completes the parent and clears caches when post-round discovery fails (background=%s)', async background => {
  const { service } = fixture();
  service.flightService.getEnabledOriginAirports.mockResolvedValueOnce(['广州']).mockRejectedValue(new Error('read unavailable'));
  await refresh(service, background);
  expect(service.completeCrawlerLog.mock.calls.find(([id]: [number]) => id === 1)[1]).toBe(false);
  expect(service.clearPlanCaches).toHaveBeenCalledTimes(1);
  expect(service.isCrawlerRunning).toBe(false);
});

it.each([false, true])('blocks publication when a known initial origin fails on only part of a usable day (background=%s)', async background => {
  const { service } = fixture();
  service.flightService.getEnabledOriginAirports.mockResolvedValue(['广州', '宁波']);
  service.crawlSinglePageWithBrowser.mockImplementation(async (_browser: unknown, origin: string) => {
    if (origin === '宁波') throw new Error('source timeout');
    return [{ origin }];
  });
  await refresh(service, background);
  const parent = service.completeCrawlerLog.mock.calls.find(([id]: [number]) => id === 1);
  expect(parent[1]).toBe(false);
  expect(parent[2].details.coverageReport.failed).toBe(2);
  expect(parent[2].details.coverageReport.complete).toBe(false);
});

it('retries only a failed origin/date once, without repeating its successful peers', async () => {
  const { service } = fixture();
  service.flightService.getEnabledOriginAirports.mockResolvedValue(['广州', '宁波']);
  let failed = false;
  service.crawlSinglePageWithBrowser.mockImplementation(async (_browser: unknown, origin: string, date: string) => {
    if (origin === '宁波' && date === dates[0] && !failed) { failed = true; throw new Error('temporary timeout'); }
    return [{ origin }];
  });
  const result = await refresh(service);
  expect(result.success).toBe(true);
  expect(calls(service).filter(x => x === `宁波@${dates[0]}`)).toHaveLength(2);
  expect(calls(service).filter(x => x.startsWith('广州@'))).toHaveLength(2);
  const parent = service.completeCrawlerLog.mock.calls.find(([id]: [number]) => id === 1);
  expect(parent[2].details.coverageReport).toMatchObject({ version: 1, expected: 4, success: 4, empty: 0, failed: 0, unqueried: 0, complete: true });
  const child = service.completeCrawlerLog.mock.calls.find(([, , result]: [number, boolean, any]) => result.details?.originResults?.some((x: any) => x.origin === '宁波' && x.attempts === 2));
  expect(child).toBeDefined();
});

it('persists empty and unqueried states separately when stopped during a day', async () => {
  const { service } = fixture();
  service.flightService.getEnabledOriginAirports.mockResolvedValue(['广州', '宁波', '南阳', '柳州']);
  service.crawlSinglePageWithBrowser.mockImplementation(async () => { service.stopRequested = true; return []; });
  await refresh(service);
  const parent = service.completeCrawlerLog.mock.calls.find(([id]: [number]) => id === 1);
  expect(parent[2].details.coverageReport.empty).toBeGreaterThan(0);
  expect(parent[2].details.coverageReport.unqueried).toBeGreaterThan(0);
  expect(parent[1]).toBe(false);
});

it('keeps the admission lock until stopped workers exit instead of allowing a second refresh', async () => {
  const { service } = fixture();
  service.isCrawlerRunning = true;
  service.runningTaskId = 99;
  const chain: any = { update: () => chain, set: () => chain, where: () => chain, execute: async () => ({ affected: 1 }) };
  service.crawlerLogRepository.createQueryBuilder = () => chain;
  await service.forceStop();
  expect(service.stopRequested).toBe(true);
  expect(service.isCrawlerRunning).toBe(true);
  expect(service.runningTaskId).toBe(99);
  const result = await service.initializeRefreshFlightsByDateRange({ startDate: dates[0], endDate: dates[1] });
  expect(result.success).toBe(false);
  expect(service.crawlSinglePageWithBrowser).not.toHaveBeenCalled();
});

it('atomically reserves the refresh lock before asynchronous log creation', async () => {
  const { service } = fixture();
  const results = await Promise.all([refresh(service), refresh(service)]);
  expect(results.filter(result => result.success)).toHaveLength(1);
  expect(results.filter(result => !result.success)).toHaveLength(1);
  expect(new Set(calls(service)).size).toBe(calls(service).length);
});

it('rejects impossible calendar dates instead of silently normalizing the requested window', async () => {
  const { service } = fixture();
  await expect(service.initializeRefreshFlightsByDateRange({ startDate: '2099-02-31', endDate: '2099-03-15', planOnly: true })).rejects.toThrow();
  expect(service.flightService.getEnabledOriginAirports).not.toHaveBeenCalled();
});

it('completeCrawlerLog preserves existing airportCount, flightCount and details when omitted', async () => {
  const { service } = fixture();
  service.crawlerLogRepository.findOne = jest.fn(async () => ({ id: 9, startTime: new Date(Date.now() - 1000) }));
  service.crawlerLogRepository.update = jest.fn(async () => ({ affected: 1 }));
  await CrawlerService.prototype['completeCrawlerLog'].call(service, 9, false, { errorMessage: '日期任务执行失败（task_failed），禁止发布' });
  const update = service.crawlerLogRepository.update.mock.calls[0][1];
  expect(update).not.toHaveProperty('airportCount');
  expect(update).not.toHaveProperty('flightCount');
  expect(update).not.toHaveProperty('details');
  expect(update).toMatchObject({ status: 'failed', errorMessage: '日期任务执行失败（task_failed），禁止发布' });
});

it('runRefreshCoverage reconstructs a failed day from persisted child originResults instead of marking all unqueried', async () => {
  const { service } = fixture();
  const date = dates[0];
  const persisted = {
    date, airports: ['广州', '宁波'], originResults: [
      { origin: '广州', status: 'success', count: 1, attempts: 1 },
      { origin: '宁波', status: 'failed', count: 0, attempts: 1, errorCode: 'invalid_flight' },
    ],
  };
  service.crawlerLogRepository = {
    findOne: jest.fn(async () => ({ id: 2, details: JSON.stringify(persisted) })),
    update: jest.fn(async () => ({ affected: 1 })),
  };
  service.completeCrawlerLog = jest.fn();
  service.createCrawlerLog = jest.fn(async () => ({ id: 2 }));
  service.updateCrawlerLog = jest.fn(async () => {});
  service.clearPlanCaches = jest.fn(async () => {});
  service.executeDailyTask = jest.fn().mockRejectedValueOnce(new Error('task failed https://secret.invalid token=abc'));
  service.flightService.getEnabledOriginAirports = jest.fn(async () => ['广州', '宁波']);
  const executionPlan: any = { airportList: [], taskList: [] };
  const outcome = await CrawlerService.prototype['runRefreshCoverage'].call(service, 1, [date], ['广州', '宁波'], executionPlan).catch((error: Error) => error);
  expect(outcome).not.toBeInstanceOf(Error);
  expect(outcome.taskResults).toHaveLength(1);
  expect(outcome.taskResults[0].originResults).toEqual(expect.arrayContaining([
    expect.objectContaining({ origin: '广州', status: 'success', count: 1, attempts: 1 }),
    expect.objectContaining({ origin: '宁波', status: 'failed', count: 0, attempts: 1, errorCode: 'invalid_flight' }),
  ]));
  const coverage = summarizeCoverage(['广州', '宁波'], [date], outcome.taskResults);
  expect(coverage).toMatchObject({ expected: 2, success: 1, empty: 0, failed: 1, unqueried: 0, complete: false });
  const childCompletion = service.completeCrawlerLog.mock.calls.find(([id]: [number]) => id === 2);
  expect(childCompletion[2].errorMessage).not.toContain('secret.invalid');
  expect(childCompletion[2].errorMessage).not.toContain('token=abc');
});
