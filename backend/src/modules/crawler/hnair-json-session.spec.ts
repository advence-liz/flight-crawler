import { EventEmitter } from 'node:events';
import { querySchedulePage } from './hnair-json';

type Origin = { origin: string; code: string };

function sessionFixture(origins: Origin[] = [{ origin: '北京首都', code: 'PEK' }, { origin: '广州', code: 'CAN' }]) {
  let pathname = '/blank';
  let selectedCode: string | undefined;
  let selectedDate: string | undefined;
  let directoryFetches = 0;
  let gotoCalls = 0;
  let goBackCalls = 0;
  const queries: Array<{ orig: string; date: string; cards: string[] }> = [];
  const cardClicks: string[] = [];
  const cardState = new Map<string, boolean>([['666', false], ['2666', false]]);
  const aliases = origins.map(value => ({ displayName: value.origin, code: value.code }));
  const directoryBody = { success: true, data: { sortObj: { airportList: aliases } } };

  const cardElements = ['666', '2666'].map(card => {
    const element: any = {
      textContent: `${card}权益卡航班`,
      outerHTML: `<span>${card}权益卡航班</span>`,
      closest: (selector: string) => selector === '.search-item' ? item : null,
      click: () => {
        cardState.set(card, !cardState.get(card));
        cardClicks.push(card);
      },
    };
    const item = {
      querySelector: (selector: string) => selector === 'i.icon-checked' && cardState.get(card) ? {} : null,
    };
    return element;
  });
  const airportRows = origins.map(value => {
    const span = { textContent: value.origin };
    return {
      code: value.code,
      querySelectorAll: () => [span],
      querySelector: () => span,
      getBoundingClientRect: () => ({ height: 1 }),
      click: () => { selectedCode = value.code; },
    };
  });
  const dates = ['20261216', '20261217'].map(value => ({
    getAttribute: () => value,
    matches: () => false,
    click: () => { selectedDate = value; },
  }));
  const document = {
    querySelectorAll: (selector: string) => {
      if (selector === 'span,div,label') return cardElements;
      if (selector === '.hna-airport-modal .item') return airportRows;
      if (selector === '.hna-airport-modal span') return airportRows.flatMap(row => row.querySelectorAll());
      if (selector === '.hna-calendar-container .cell[data-date]') return dates;
      return [];
    },
  };
  const page = Object.assign(new EventEmitter(), {
    url: () => `https://m.hnair.com${pathname}`,
    $: async () => pathname === '/hnams/plusMember/ableAirlineQuery' ? {} : null,
    setDefaultTimeout: () => {},
    setViewport: async () => {},
    goto: async () => { gotoCalls++; pathname = '/hnams/plusMember/ableAirlineQuery'; },
    goBack: async () => { goBackCalls++; pathname = '/hnams/plusMember/ableAirlineQuery'; return {}; },
    isClosed: () => false,
    waitForSelector: async () => {},
    waitForFunction: async (fn: (...args: any[]) => any, _options: any, ...args: any[]) => {
      if (fn.name === 'airportOptionIndex') {
        const previous = (global as any).document;
        (global as any).document = document;
        try { if (!fn(...args)) throw new Error('airport_option_timeout'); }
        finally { (global as any).document = previous; }
        return;
      }
    },
    evaluate: async (fn: (...args: any[]) => any, ...args: any[]) => {
      if (args.length === 1 && typeof args[0] === 'string' && args[0].includes('getAirportCityList')) {
        directoryFetches++;
        return { status: 200, body: directoryBody };
      }
      const previous = (global as any).document;
      (global as any).document = document;
      try { return await fn(...args); }
      finally { (global as any).document = previous; }
    },
    click: async (selector: string) => {
      if (selector !== '::-p-text(查询航班)') return;
      if (!selectedCode || !selectedDate) throw new Error('missing_selection');
      const cards = ['666', '2666'].filter(card => cardState.get(card));
      queries.push({ orig: selectedCode, date: selectedDate, cards });
      pathname = '/hnams/plusMember/airlineQueryList';
      const request = {
        url: () => 'https://app.hnair.com/trip/flyPlus/rightsSearch',
        method: () => 'POST',
        postData: () => JSON.stringify({ data: { orig: selectedCode, fltDate: selectedDate, rightsType: cards } }),
      };
      const row = {
        flightNo: 'HU1001', depCity: origins.find(value => value.code === selectedCode)!.origin,
        depAirPort: selectedCode, arrCity: '北京首都', arrAirPort: 'PEK', flightDate: selectedDate,
        depTime: '08:00', arrTime: '11:00', cardType: cards.join('/'),
      };
      page.emit('request', request);
      page.emit('response', { request: () => request, status: () => 200, json: async () => ({ success: true, data: { flights: [row] } }) });
    },
  });
  return { page, queries, cardClicks, stats: () => ({ gotoCalls, goBackCalls, directoryFetches }), pathname: () => pathname };
}

describe('reusable schedule page sessions', () => {
  it('reuses a warm page with one airport directory fetch and idempotent card selection', async () => {
    const fixture = sessionFixture();
    const session = {};
    const signal = new AbortController().signal;
    const first = await querySchedulePage(fixture.page, '北京首都', '2026-12-16', ['666权益卡航班', '2666权益卡航班'], signal, session);
    const second = await querySchedulePage(fixture.page, '广州', '2026-12-17', ['666权益卡航班'], signal, session);
    const third = await querySchedulePage(fixture.page, '北京首都', '2026-12-17', ['666权益卡航班', '2666权益卡航班'], signal, session);
    expect(first[0]).toMatchObject({ flightNo: 'HU1001', origin: '北京首都', cardType: '666权益卡航班,2666权益卡航班' });
    expect(second[0]).toMatchObject({ origin: '广州', cardType: '666权益卡航班' });
    expect(third[0]).toMatchObject({ origin: '北京首都', cardType: '666权益卡航班,2666权益卡航班' });
    expect(fixture.stats()).toEqual({ gotoCalls: 1, goBackCalls: 2, directoryFetches: 1 });
    expect(fixture.queries).toEqual([
      { orig: 'PEK', date: '20261216', cards: ['666', '2666'] },
      { orig: 'CAN', date: '20261217', cards: ['666'] },
      { orig: 'PEK', date: '20261217', cards: ['666', '2666'] },
    ]);
    expect(fixture.cardClicks).toEqual(['666', '2666', '2666', '2666']);
    expect(fixture.page.listenerCount('request')).toBe(0);
  });

  it('maps a failed airport directory fetch to a retryable network failure', async () => {
    const fixture = sessionFixture();
    const originalEvaluate = fixture.page.evaluate;
    fixture.page.evaluate = async (fn: (...args: any[]) => any, ...args: any[]) => {
      if (args.length === 1 && typeof args[0] === 'string' && args[0].includes('getAirportCityList')) throw new Error('network down');
      return originalEvaluate(fn, ...args);
    };
    await expect(querySchedulePage(fixture.page, '北京首都', '2026-12-16', ['666权益卡航班'], new AbortController().signal, {}))
      .rejects.toMatchObject({ code: 'schedule_network_failure' });
  });

  it('returns to the search page with goto when history cannot provide it', async () => {
    const fixture = sessionFixture();
    const session: any = { initialized: true, directory: { status: 200, body: { success: true, data: { sortObj: { airportList: [{ displayName: '北京首都', code: 'PEK' }] } } } } };
    fixture.page.url = () => 'https://m.hnair.com/hnams/plusMember/ableAirlineQuery';
    fixture.page.$ = async () => null;
    fixture.page.waitForFunction = async () => {};
    await expect(querySchedulePage(fixture.page, '北京首都', '2026-12-16', ['666权益卡航班'], new AbortController().signal, session))
      .resolves.toHaveLength(1);
    expect(fixture.stats()).toEqual({ gotoCalls: 1, goBackCalls: 0, directoryFetches: 0 });
  });
});
