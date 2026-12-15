import { Flight } from '../flight/entities/flight.entity';

export class ScheduleError extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}

function httpFailure(status: number): ScheduleError {
  const code = [401, 403, 429].includes(status) ? 'schedule_upstream_rejected'
    : status >= 500 && status <= 599 ? 'schedule_http_transient' : 'schedule_http_failure';
  return new ScheduleError('http_failure', code);
}

type ScheduleQuery = { orig: string; fltDate: string; rightsType: string[] };
export type ScheduleRow = {
  flightNo: string;
  depCity: string;
  arrCity: string;
  depAirPort: string;
  arrAirPort: string;
  flightDate: string;
  depTime: string;
  arrTime: string;
  cardType: string;
};

export function scheduleStrategy(value = process.env.CRAWLER_STRATEGY): 'dom' | 'json' {
  if (value === undefined || value === 'dom') return 'dom';
  if (value === 'json') return 'json';
  throw new Error('invalid_schedule_strategy');
}

export function isScheduleRequest(request: any): boolean {
  try {
    const url = new URL(request.url());
    return url.origin === 'https://app.hnair.com' && url.pathname === '/trip/flyPlus/rightsSearch' && request.method() === 'POST';
  } catch { return false; }
}

export function matchesScheduleRequest(request: any, expected: ScheduleQuery): boolean {
  try {
    if (!isScheduleRequest(request)) return false;
    const data = JSON.parse(request.postData()).data;
    return data.orig === expected.orig && data.fltDate === expected.fltDate && Array.isArray(data.rightsType)
      && JSON.stringify([...data.rightsType].sort()) === JSON.stringify([...expected.rightsType].sort());
  } catch { return false; }
}

export function parseSchedule(status: number, body: any, expected: ScheduleQuery): ScheduleRow[] {
  if (status !== 200) throw httpFailure(status);
  if (body?.success === false && body.errorCode === 'TP00009') {
    const flights = body.data?.flights;
    if (flights != null && (!Array.isArray(flights) || flights.length !== 0)) throw new Error('invalid_schema');
    return [];
  }
  if (body?.success !== true) throw new ScheduleError('business_failure', body?.success === false ? 'schedule_upstream_rejected' : 'schedule_invalid_schema');
  if (!Array.isArray(body.data?.flights)) throw new Error('invalid_schema');
  for (const row of body.data.flights) {
    if (!row || typeof row.flightNo !== 'string' || !/^[A-Z0-9]{2}\d{3,4}$/.test(row.flightNo)
      || !['depCity', 'arrCity', 'cardType'].every(key => typeof row[key] === 'string' && row[key].trim())
      || !['depAirPort', 'arrAirPort'].every(key => typeof row[key] === 'string' && /^[A-Z]{3}$/.test(row[key]))
      || !['depTime', 'arrTime'].every(key => typeof row[key] === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(row[key]))
      || row.flightDate !== expected.fltDate || row.depAirPort !== expected.orig
      || !row.cardType.split('/').every((card: string) => ['666', '2666'].includes(card) && expected.rightsType.includes(card))
      || new Set(row.cardType.split('/')).size !== row.cardType.split('/').length) throw new Error('invalid_flight');
  }
  return body.data.flights;
}

export function mapSchedule(rows: ScheduleRow[]): Partial<Flight>[] {
  const crawledAt = new Date();
  return rows.map(row => {
    const date = `${row.flightDate.slice(0, 4)}-${row.flightDate.slice(4, 6)}-${row.flightDate.slice(6, 8)}`;
    // SQLite stores Beijing wall time in UTC fields; this is not an instant conversion.
    const departureTime = new Date(`${date}T${row.depTime}:00.000Z`);
    const arrivalTime = new Date(`${date}T${row.arrTime}:00.000Z`);
    if (arrivalTime < departureTime) arrivalTime.setUTCDate(arrivalTime.getUTCDate() + 1);
    return {
      flightNo: row.flightNo, origin: row.depCity, destination: row.arrCity,
      departureTime, arrivalTime, crawledAt,
      cardType: ['666', '2666'].filter(card => row.cardType.split('/').includes(card)).map(card => `${card}权益卡航班`).join(','),
    };
  });
}

export function readSchedule(
  page: any,
  trigger: () => unknown,
  expected: ScheduleQuery,
  { timeoutMs = 20000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ScheduleRow[]> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRequest: any;
    const finish = (error?: Error, value?: ScheduleRow[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const [name, listener] of Object.entries(listeners)) page.off(name, listener);
      signal?.removeEventListener('abort', aborted);
      if (error) reject(error); else resolve(value!);
    };
    const aborted = () => finish(new Error('aborted'));
    const listeners = {
      request(request: any) {
        if (!matchesScheduleRequest(request, expected)) return;
        if (activeRequest) { finish(new Error('ambiguous_query')); return; }
        activeRequest = request;
      },
      response(response: any) {
        if (!activeRequest || response.request() !== activeRequest) return;
        if (response.status() !== 200) { finish(httpFailure(response.status())); return; }
        Promise.resolve().then(() => response.json()).then(data => {
          if (settled) return;
          try { finish(undefined, parseSchedule(response.status(), data, expected)); }
          catch (error) { finish(error as Error); }
        }, () => finish(new Error('invalid_json')));
      },
      requestfailed(request: any) { if (request === activeRequest) finish(new ScheduleError('network_failure', 'schedule_network_failure')); },
      close() { finish(new Error('page_closed')); },
      error() { finish(new Error('page_error')); },
    };
    const timer = setTimeout(() => finish(new ScheduleError('timeout', 'schedule_query_timeout')), timeoutMs);
    if (signal?.aborted) { finish(new Error('aborted')); return; }
    for (const [name, listener] of Object.entries(listeners)) page.on(name, listener);
    signal?.addEventListener('abort', aborted, { once: true });
    Promise.resolve().then(() => { if (!settled) return trigger(); }).catch(() => finish(new Error('trigger_failure')));
  });
}

export function parseAirportCode(status: number, body: any, origin: string): string {
  if (status !== 200) throw new ScheduleError('invalid_airports', httpFailure(status).code);
  if (body?.success === false) throw new ScheduleError('business_failure', 'schedule_upstream_rejected');
  if (body?.success !== true || !Array.isArray(body.data?.sortObj?.airportList)) throw new Error('invalid_airports');
  const airports = body.data.sortObj.airportList.filter((airport: any) => airport?.displayName === origin);
  if (!airports.every((airport: any) => typeof airport.code === 'string' && /^[A-Z]{3}$/.test(airport.code))) throw new Error('invalid_airports');
  const codes = new Set<string>(airports.map((airport: any) => airport.code));
  if (codes.size !== 1) throw new Error('ambiguous_airport');
  return [...codes][0];
}

export type AirportAlias = { code: string; label: string };
export type AirportSelection = { code: string; aliases: AirportAlias[] };

function airportAliases(body: any): AirportAlias[] {
  return body.data.sortObj.airportList
    .filter((airport: any) => typeof airport?.displayName === 'string' && airport.displayName.trim()
      && typeof airport.code === 'string' && /^[A-Z]{3}$/.test(airport.code))
    .map((airport: any) => ({ code: airport.code, label: airport.displayName }));
}

export function parseAirportSelection(status: number, body: any, origin: string): AirportSelection {
  return { code: parseAirportCode(status, body, origin), aliases: airportAliases(body) };
}

export function waitForAirportSelection(page: any, origin: string, signal?: AbortSignal, timeoutMs = 15000): Promise<AirportSelection> {
  return page.waitForResponse((response: any) => {
    const url = new URL(response.url());
    return url.origin === 'https://app.hnair.com' && url.pathname === '/mapp/webservice/v2/common/airport/getAirportCityList' && response.request().method() !== 'OPTIONS';
  }, { timeout: timeoutMs, signal }).then(async (response: any) => {
    const body = await response.json();
    return parseAirportSelection(response.status(), body, origin);
  });
}

/** Standalone function: also executed in Chrome. Prefer the longest exact airport label, not a city substring. */
export function airportOptionIndex(aliases: AirportAlias[], code: string, click = false, options?: string[][]): number {
  const normalize = (label: string) => label.replace(/\s+/g, '').replace(/(?:国际)?机场$/, '');
  const labels = new Map<string, Set<string>>();
  for (const alias of aliases) {
    const label = normalize(alias.label);
    if (!label) continue;
    if (!labels.has(label)) labels.set(label, new Set());
    labels.get(label)!.add(alias.code);
  }
  const rows = options ? undefined : [...document.querySelectorAll('.hna-airport-modal .item')]
    .filter(row => (row as HTMLElement).getBoundingClientRect().height > 0);
  const values = options ?? rows!.map(row => [
    ...[...row.querySelectorAll('span')].map(span => span.textContent || ''),
    row.querySelector('.left-info')?.textContent || row.textContent || '',
  ]);
  const candidates: Array<{ index: number; score: number; codes: Set<string> }> = [];
  values.forEach((tokens, index) => {
    let score = 0;
    const codes = new Set<string>();
    for (const token of tokens) {
      const label = normalize(token);
      const matches = labels.get(label);
      if (!matches || label.length < score) continue;
      if (label.length > score) { score = label.length; codes.clear(); }
      for (const match of matches) codes.add(match);
    }
    if (codes.has(code)) candidates.push({ index, score, codes });
  });
  if (!candidates.length) return 0;
  const score = Math.max(...candidates.map(candidate => candidate.score));
  const best = candidates.filter(candidate => candidate.score === score);
  // Hot and alphabetical lists can repeat the same IATA. Only cross-code ambiguity is unsafe.
  if (best.some(candidate => candidate.codes.size !== 1 || !candidate.codes.has(code))) throw new Error('ambiguous_airport_option');
  if (click) {
    if (!rows) throw new Error('missing_airport_options');
    (rows[best[0].index] as HTMLElement).click();
  }
  return best[0].index + 1; // Positive even for the first row, so waitForFunction can finish.
}

export type SchedulePageSession = {
  initialized?: boolean;
  directory?: { status: number; body: any };
};

const SEARCH_URL = 'https://m.hnair.com/hnams/plusMember/ableAirlineQuery';
const RESULTS_PATH = '/hnams/plusMember/airlineQueryList';
const AIRPORT_DIRECTORY_URL = 'https://app.hnair.com/mapp/webservice/v2/common/airport/getAirportCityList';

async function prepareSearchPage(page: any, session: SchedulePageSession, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (!session.initialized) {
    await page.goto(SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    signal.throwIfAborted();
    await page.waitForSelector('.dep-box');
    session.initialized = true;
    return;
  }
  let path = '';
  try { path = new URL(page.url()).pathname; } catch { /* fall through to navigation fallback */ }
  if (!path.endsWith(RESULTS_PATH)) {
    // The result route may still be committing when the response completes.
    await page.waitForFunction((expected: string) => location.pathname.endsWith(expected), { timeout: 10000 }, RESULTS_PATH).catch(() => {});
    try { path = new URL(page.url()).pathname; } catch { path = ''; }
  }
  if (path.endsWith(RESULTS_PATH)) {
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null);
  }
  const ready = await Promise.resolve(page.$?.('.dep-box')).catch(() => null);
  if (!ready) await page.goto(SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  signal.throwIfAborted();
  await page.waitForSelector('.dep-box');
}

async function loadAirportDirectory(page: any, session: SchedulePageSession): Promise<{ status: number; body: any }> {
  if (session.directory) return session.directory;
  let directory: { status: number; body: any };
  try {
    directory = await page.evaluate(async (url: string) => {
      const response = await fetch(url);
      let body: any = null;
      try { body = await response.json(); } catch { /* invalid_json handled below */ }
      return { status: response.status, body };
    }, AIRPORT_DIRECTORY_URL);
  } catch {
    throw new ScheduleError('network_failure', 'schedule_network_failure');
  }
  if (!directory || typeof directory.status !== 'number' || !directory.body) throw new Error('invalid_airports');
  session.directory = directory;
  return directory;
}

export async function querySchedulePage(page: any, origin: string, date: string, cardTypes: string[], signal: AbortSignal, session?: SchedulePageSession): Promise<Partial<Flight>[]> {
  const cards = cardTypes.map(card => {
    if (card === '666权益卡航班') return '666';
    if (card === '2666权益卡航班') return '2666';
    throw new Error('invalid_cards');
  });
  if (!cards.length || new Set(cards).size !== cards.length) throw new Error('invalid_cards');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) throw new Error('invalid_date');
  signal.throwIfAborted();
  page.setDefaultTimeout(30000);
  await page.setViewport({ width: 390, height: 844 });
  if (session) {
    await prepareSearchPage(page, session, signal);
    const directory = await loadAirportDirectory(page, session);
    const airport = parseAirportSelection(directory.status, directory.body, origin);
    signal.throwIfAborted();
    await page.click('.dep-box');
    await page.waitForFunction(airportOptionIndex, { timeout: 30000 }, airport.aliases, airport.code);
    signal.throwIfAborted();
    const selected = await page.evaluate(airportOptionIndex, airport.aliases, airport.code, true);
    if (!selected) throw new Error('missing_airport_option');
    await page.waitForSelector('.am-modal-wrap.hna-airport-modal', { hidden: true });
    await page.click('.date-box');
    await page.waitForSelector('.hna-calendar-container .cell[data-date]');
    await page.evaluate((value: string) => {
      const cell = [...document.querySelectorAll('.hna-calendar-container .cell[data-date]')].find(e => e.getAttribute('data-date') === value.replace(/-/g, ''));
      if (!cell || cell.matches('.disabled,.past,.inactive,[disabled]')) throw new Error('unavailable_date');
      (cell as HTMLElement).click();
    }, date);
    // Reused pages keep the previous card selection; set the exact requested state idempotently.
    await page.evaluate((wanted: string[]) => {
      for (const card of ['666', '2666']) {
        const label = `${card}权益卡航班`;
        const options = [...document.querySelectorAll('span,div,label')]
          .filter(e => e.textContent?.trim() === label)
          .sort((a, b) => (a as HTMLElement).outerHTML.length - (b as HTMLElement).outerHTML.length);
        if (!options.length) throw new Error('missing_card');
        const option = options[0] as HTMLElement;
        const item = option.closest('.search-item');
        const checked = !!item?.querySelector('i.icon-checked');
        if (checked !== wanted.includes(card)) option.click();
      }
    }, cards);
    signal.throwIfAborted();
    return mapSchedule(await readSchedule(page, () => page.click('::-p-text(查询航班)'), { orig: airport.code!, fltDate: date.replace(/-/g, ''), rightsType: cards }, { signal, timeoutMs: 30000 }));
  }
  // The page preloads the airport city list during startup, so attach the listener
  // before navigation; the timeout budget covers navigation plus that preload.
  const airportCode = waitForAirportSelection(page, origin, signal, 60000)
    .then((selection: AirportSelection) => ({ ...selection, error: undefined }), (error: unknown) => ({ code: undefined, aliases: [], error }));
  await page.goto('https://m.hnair.com/hnams/plusMember/ableAirlineQuery', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForSelector('.dep-box');
  await page.click('.dep-box');
  const airport = await airportCode;
  if (airport.error) throw airport.error;
  await page.waitForFunction(airportOptionIndex, { timeout: 30000 }, airport.aliases, airport.code);
  signal.throwIfAborted();
  const selected = await page.evaluate(airportOptionIndex, airport.aliases, airport.code, true);
  if (!selected) throw new Error('missing_airport_option');
  await page.waitForSelector('.am-modal-wrap.hna-airport-modal', { hidden: true });
  await page.click('.date-box');
  await page.waitForSelector('.hna-calendar-container .cell[data-date]');
  await page.evaluate((date: string) => {
    const cell = [...document.querySelectorAll('.hna-calendar-container .cell[data-date]')].find(e => e.getAttribute('data-date') === date.replace(/-/g, ''));
    if (!cell || cell.matches('.disabled,.past,.inactive,[disabled]')) throw new Error('unavailable_date');
    (cell as HTMLElement).click();
  }, date);
  for (const card of cards) {
    await page.evaluate((card: string) => {
      const options = [...document.querySelectorAll('span,div,label')].filter(e => e.textContent?.trim() === `${card}权益卡航班`).sort((a, b) => a.outerHTML.length - b.outerHTML.length);
      if (!options.length) throw new Error('missing_card');
      (options[0] as HTMLElement).click();
    }, card);
  }
  signal.throwIfAborted();
  return mapSchedule(await readSchedule(page, () => page.click('::-p-text(查询航班)'), { orig: airport.code!, fltDate: date.replace(/-/g, ''), rightsType: cards }, { signal, timeoutMs: 30000 }));
}
