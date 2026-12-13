import { CrawlerService } from './crawler.service';

jest.mock('puppeteer', () => ({
  launch: jest.fn(async () => ({ close: jest.fn(async () => {}) })),
}));

const dates = ['2027-01-04', '2027-01-05'];
function fixture() {
  const service: any = Object.create(CrawlerService.prototype);
  const enabled = new Set(['广州']);
  let logId = 0;
  service.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  service.stopRequested = false;
  service.isCrawlerRunning = false;
  service.flightService = {
    getEnabledOriginAirports: jest.fn(async () => [...enabled]),
    deleteFlightsByOriginAndDate: jest.fn(async () => 0),
    saveFlights: jest.fn(async () => {}),
  };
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
  expect(calls(service)).toEqual(['宁波@2027-01-04', '宁波@2027-01-05', '广州@2027-01-04', '广州@2027-01-05'].sort());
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
  expect(calls(service)).toContain('南通@2027-01-04');
  expect(calls(service)).toContain('南通@2027-01-05');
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
  expect(calls(service)).toEqual(['广州@2027-01-04', '广州@2027-01-05']);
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
