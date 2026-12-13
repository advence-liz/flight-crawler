import { CrawlerService } from './crawler.service';

// Exercises the actual page.evaluate extractor with observed HNA card fields.
// Browser transport is mocked; no live source, database or paid model calls.
function source(cards: string[], apiFlights?: Array<{ flightNo: string; destination: string; departureTime: string; arrivalTime: string }>, cardTags = ['666', '2666'], requestOverride: Record<string, unknown> = {}) {
  const origin = '西宁';
  const rows = cards.map(flightNo => ({
    textContent: `${origin}郑州新海航 | 祥鹏航空${flightNo}${cardTags.join('')}21:25 - 23:25班期/每周一二三四五六日`,
    innerHTML: '', parentElement: null, previousElementSibling: null,
    querySelector: (selector: string) => selector === '.seg-item.seg-dep' ? { textContent: origin }
      : selector === '.seg-item.seg-arr' ? { textContent: '郑州' }
      : selector === '.flight-no' ? { textContent: `新海航 | 祥鹏航空${flightNo}` } : null,
    querySelectorAll: (selector: string) => selector === '.rights .tag' ? cardTags.map(textContent => ({ textContent })) : [],
  }));
  const document = {
    body: { textContent: cards.length ? rows.map(r => r.textContent).join('') : '暂时没有可预订的航班' },
    querySelector: () => null,
    querySelectorAll: (selector: string) => selector === '.flight-item' ? rows : [],
  };
  const handlers: Record<string, (...args: any[]) => any> = {};
  const page = {
    on: jest.fn((event, handler) => { handlers[event] = handler; }),
    setViewport: jest.fn(), setUserAgent: jest.fn(), goto: jest.fn(),
    content: jest.fn().mockResolvedValue('出发地 666 2666'), close: jest.fn().mockResolvedValue(undefined),
    waitForResponse: jest.fn().mockResolvedValue({ status: () => 200, json: async () => ({ success: true, data: { sortObj: { airportList: [{ displayName: origin, code: 'XNN' }] } } }) }),
    evaluate: jest.fn(async (fn, ...args) => {
      const previous = (global as any).document;
      (global as any).document = document;
      try { return fn(...args); } finally { (global as any).document = previous; }
    }),
  };
  const service: any = Object.create(CrawlerService.prototype);
  service.stopRequested = false;
  service.screenshotDir = '/tmp';
  service.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  service.pause = jest.fn();
  service.selectCardType = jest.fn().mockResolvedValue(true);
  service.selectOrigin = jest.fn().mockResolvedValue(true);
  service.selectDate = jest.fn().mockResolvedValue(true);
  service.clickSearchButton = jest.fn(async () => {
    const rights = { url: () => 'https://app.hnair.com/trip/flyPlus/rightsSearch', resourceType: () => 'xhr', method: () => 'POST',
      postData: () => JSON.stringify({ data: { orig: 'XNN', fltDate: '20261214', rightsType: ['666', '2666'], ...requestOverride } }) };
    handlers.request(rights);
    await handlers.response({ request: () => rights, status: () => 200, headers: () => ({ 'content-type': 'application/json' }),
      json: async () => ({ success: true, data: { flights: cards.map(flightNo => ({ flightNo, depCity: origin, arrCity: '郑州', depAirPort: 'XNN', arrAirPort: 'CGO', flightDate: '20261214', depTime: '21:25', arrTime: '23:25', cardType: cardTags.filter(tag => ['666', '2666'].includes(tag)).join('/') || '666/2666' })) } }) });
    const request = { url: () => apiFlights ? 'https://m.hnair.com/hnams/flightQuery' : 'https://m.hnair.com/hnams/static/js/9813.a53d50c8.chunk.js', resourceType: () => apiFlights ? 'xhr' : 'script' };
    handlers.request(request);
    await handlers.response({ request: () => request, status: () => 200, headers: () => ({ 'content-type': apiFlights ? 'application/json' : 'application/javascript' }),
      text: async () => '/* completed result script */', json: async () => ({ data: { flights: apiFlights } }) });
    return true;
  });
  const context = { newPage: jest.fn(async () => page), close: jest.fn(async () => {}) };
  const browser = { newPage: jest.fn(async () => page), createBrowserContext: jest.fn(async () => context) };
  return { service, page, context, browser, query: () => service.crawlFlightsByDate(origin, '2026-12-14', ['666权益卡航班', '2666权益卡航班'], browser) };
}

it.each([true, false])('isolates each DOM query and closes its context on success=%s', async succeeds => {
  const { query, context, browser } = source(succeeds ? ['HU7382'] : ['invalid']);
  if (succeeds) await expect(query()).resolves.toHaveLength(1);
  else await expect(query()).rejects.toMatchObject({ code: 'CRAWL_RESPONSE_INVALID' });
  expect(browser.createBrowserContext).toHaveBeenCalledTimes(1);
  expect(browser.newPage).not.toHaveBeenCalled();
  expect(context.close).toHaveBeenCalledTimes(1);
});
it('closes the fresh context when creating its DOM page fails', async () => {
  const { query, context } = source([]);
  context.newPage.mockRejectedValueOnce(new Error('page_creation_failed'));
  await expect(query()).rejects.toThrow('page_creation_failed');
  expect(context.close).toHaveBeenCalledTimes(1);
});

it.each(['8L9518', '9H8350', '9H8428', '3U1234', 'HU7744', '9H850'])('extracts the actual HNA card for %s', async flightNo => {
  const { query, page } = source([flightNo]);
  const flights = await query();
  expect(flights).toHaveLength(1);
  expect(flights[0]).toMatchObject({ flightNo, origin: '西宁', destination: '郑州', cardType: '666权益卡航班,2666权益卡航班' });
  expect(flights[0].departureTime.getUTCHours()).toBe(21);
  expect(flights[0].departureTime.getUTCMinutes()).toBe(25);
  expect(page.close).toHaveBeenCalled();
});
it('preserves every letter and numeric-leading airline in a mixed result list', async () => {
  const { query } = source(['HU7744', '8L9518', '9H8350']);
  expect((await query()).map((f: { flightNo: string }) => f.flightNo)).toEqual(['HU7744', '8L9518', '9H8350']);
});
it('rejects a partially parsed list even when one valid flight was extracted', async () => {
  const { query } = source(['HU7744', 'unrecognized flight number']);
  await expect(query()).rejects.toMatchObject({ code: 'CRAWL_RESPONSE_INVALID' });
});
it('rejects a positive API subset when the real DOM still contains another flight card', async () => {
  const { query } = source(['HU7744', '8L9518'], [{ flightNo: 'HU7744', destination: '郑州', departureTime: '21:25', arrivalTime: '23:25' }]);
  await expect(query()).rejects.toMatchObject({ code: 'CRAWL_RESPONSE_INVALID' });
});
it('does not mistake date/card digits for a flight number', async () => {
  const { query } = source(['20261214']);
  await expect(query()).rejects.toMatchObject({ code: 'CRAWL_RESPONSE_INVALID' });
});

it.each([
  { flightNo: 'HU7382', tags: ['666'], expected: '666权益卡航班' },
  { flightNo: 'HU2666', tags: ['666'], expected: '666权益卡航班' },
  { flightNo: 'FU6666', tags: ['2666'], expected: '2666权益卡航班' },
  { flightNo: 'HU7382', tags: ['2666', '666'], expected: '666权益卡航班,2666权益卡航班' },
])('reads exact card badges for $flightNo/$tags, never concatenated flight digits', async ({ flightNo, tags, expected }) => {
  const { query } = source([flightNo], undefined, tags);
  expect((await query())[0].cardType).toBe(expected);
});
it.each([{ tags: [] }, { tags: ['600'] }])('rejects missing/unknown card badges instead of guessing from surrounding text: $tags', async ({ tags }) => {
  const { query } = source(['HU7382'], undefined, tags);
  await expect(query()).rejects.toThrow();
});
it.each([{ orig: 'CNI' }, { fltDate: '20261215' }, { rightsType: ['666'] }])('never accepts empty data for a mismatched source request: %j', async override => {
  const { query } = source([], undefined, [], override);
  await expect(query()).rejects.toMatchObject({ code: 'CRAWL_RESPONSE_INVALID' });
});
