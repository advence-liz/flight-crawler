import { EventEmitter } from 'node:events';
import { querySchedulePage, airportOptionIndex, parseAirportCode } from './hnair-json';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Option = { code: string; labels: string[] };
const cases: Array<{ origin: string; code: string; aliases: Array<{ code: string; displayName: string }>; options: Option[] }> = [
  { origin: '伊犁伊宁', code: 'YIN', aliases: [{ code: 'YIN', displayName: '伊犁伊宁' }], options: [{ code: 'YIN', labels: ['伊宁', '伊犁伊宁国际机场'] }] },
  { origin: '大连', code: 'DLC', aliases: [{ code: 'DLC', displayName: '大连' }, { code: 'DLC', displayName: '大连周水子' }, { code: 'CNI', displayName: '大连长海' }], options: [{ code: 'CNI', labels: ['大连长海', '机场'] }, { code: 'DLC', labels: ['大连周水子', '机场'] }] },
  { origin: '文山砚山机场', code: 'WNH', aliases: [{ code: 'WNH', displayName: '文山砚山机场' }], options: [{ code: 'WNH', labels: ['文山', '砚山机场'] }] },
  { origin: '林芝米林', code: 'LZY', aliases: [{ code: 'LZY', displayName: '林芝米林' }], options: [{ code: 'LZY', labels: ['林芝', '米林机场'] }] },
];

function pageFixture(spec: typeof cases[number]) {
  let selected: string | undefined;
  let queries = 0;
  const cards: string[] = [];
  let defaultTimeout: number | undefined;
  const gotoOptions: any[] = [];
  const rows = spec.options.map(option => {
    const spans = option.labels.map(text => ({ textContent: text, getBoundingClientRect: () => ({ height: 1 }), click: () => { selected = option.code; } }));
    return { textContent: option.labels.join(''), querySelectorAll: () => spans, querySelector: () => ({ textContent: option.labels.join('') }),
      getBoundingClientRect: () => ({ height: 1 }), click: () => { selected = option.code; } };
  });
  const cardElements = ['666', '2666'].map(card => ({ textContent: `${card}权益卡航班`, outerHTML: `<span>${card}</span>`, click: () => cards.push(card) }));
  const calendar = { getAttribute: () => '20261214', matches: () => false, click() {} };
  const document = { querySelectorAll: (selector: string) => {
    if (selector === '.hna-airport-modal span') return rows.flatMap(row => row.querySelectorAll());
    if (selector === '.hna-airport-modal .item') return rows;
    if (selector === '.hna-calendar-container .cell[data-date]') return [calendar];
    if (selector === 'span,div,label') return cardElements;
    return [];
  } };
  const evaluate = (fn: (...args: any[]) => any, ...args: any[]) => {
    const previous = (global as any).document;
    (global as any).document = document;
    try { return fn(...args); } finally { (global as any).document = previous; }
  };
  const page = Object.assign(new EventEmitter(), {
    setDefaultTimeout(ms: number) { defaultTimeout = ms; }, setViewport: async () => {},
    goto: async (_url: string, options?: any) => { gotoOptions.push(options); }, waitForSelector: async () => {},
    waitForResponse: async () => ({ status: () => 200, json: async () => ({ success: true, data: { sortObj: { airportList: spec.aliases } } }) }),
    waitForFunction: async (fn: (...args: any[]) => any, _options: any, ...args: any[]) => {
      if (!evaluate(fn, ...args)) throw new Error('airport_option_timeout');
    },
    evaluate: async (fn: (...args: any[]) => any, ...args: any[]) => evaluate(fn, ...args),
    click: async (selector: string) => {
      if (selector !== '::-p-text(查询航班)') return;
      queries++;
      if (selected !== spec.code) throw Error('wrong_airport_selected');
      const request = { url: () => 'https://app.hnair.com/trip/flyPlus/rightsSearch', method: () => 'POST', postData: () => JSON.stringify({ data: { orig: selected, fltDate: '20261214', rightsType: cards } }) };
      page.emit('request', request);
      page.emit('response', { request: () => request, status: () => 200, json: async () => ({ success: true, data: { flights: [{
        flightNo: 'HU1001', depCity: spec.origin, depAirPort: selected, arrCity: '北京首都', arrAirPort: 'PEK', flightDate: '20261214',
        depTime: '08:00', arrTime: '11:00', cardType: '666/2666',
      }] } }) });
    },
  });
  return { page, selected: () => selected, queries: () => queries,
    navigation: () => ({ defaultTimeout, goto: gotoOptions[0] }) };
}

it.each(cases)('selects $origin by its IATA-linked full airport row, not an exact span', async spec => {
  const fixture = pageFixture(spec);
  await expect(querySchedulePage(fixture.page, spec.origin, '2026-12-14', ['666权益卡航班', '2666权益卡航班'], new AbortController().signal))
    .resolves.toEqual([expect.objectContaining({ origin: spec.origin, cardType: '666权益卡航班,2666权益卡航班' })]);
  expect(fixture.selected()).toBe(spec.code);
  expect(fixture.queries()).toBe(1);
});

it('uses runner-safe navigation and interaction timeouts without blocking preload listeners', async () => {
  const fixture = pageFixture(cases[0]);
  await querySchedulePage(fixture.page, cases[0].origin, '2026-12-14', ['666权益卡航班', '2666权益卡航班'], new AbortController().signal);
  expect(fixture.navigation()).toEqual({ defaultTimeout: 30000, goto: { waitUntil: 'domcontentloaded', timeout: 45000 } });
});

it('prefers specific airport aliases over the shared city label', () => {
  const aliases = [{ code: 'DLC', label: '大连' }, { code: 'DLC', label: '大连周水子' }, { code: 'CNI', label: '大连长海' }];
  expect(airportOptionIndex(aliases, 'DLC', false, [['大连', '大连长海机场'], ['大连', '大连周水子机场']])).toBe(2);
  expect(airportOptionIndex(aliases, 'CNI', false, [['大连', '大连长海机场'], ['大连', '大连周水子机场']])).toBe(1);
});
it('allows duplicate entries for one IATA but rejects ambiguous equal-strength aliases', () => {
  expect(airportOptionIndex([{ code: 'PEK', label: '首都' }], 'PEK', false, [['首都'], ['首都']])).toBe(1);
  expect(() => airportOptionIndex([{ code: 'PEK', label: '北京' }, { code: 'PKX', label: '北京' }], 'PEK', false, [['北京']])).toThrow('ambiguous_airport_option');
});
it('does not select an unknown airport or rely on a label substring', () => {
  expect(airportOptionIndex([{ code: 'DLC', label: '大连周水子' }], 'DLC', false, [['大连长海机场']])).toBe(0);
});

const captured: { origins: string[]; aliases: Array<{ code: string; label: string }>; options: string[][] } = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/airport-options-20261213.json'), 'utf8'),
);
describe('all 116 captured airport seeds match actual modal rows', () => {
  const body = { success: true, data: { sortObj: { airportList: captured.aliases.map(alias => ({ code: alias.code, displayName: alias.label })) } } };
  it.each(captured.origins)('resolves %s including repeated hot/alphabet entries', origin => {
    const code = parseAirportCode(200, body, origin);
    expect(airportOptionIndex(captured.aliases, code, false, captured.options)).toBeGreaterThan(0);
  });
});
