import { EventEmitter } from 'node:events';
import { readSchedule, parseSchedule, mapSchedule, scheduleStrategy, parseAirportCode } from './hnair-json';

const query = { orig: 'PEK', fltDate: '20261216', rightsType: ['666'] };
const row = { flightNo: '8L9988', depCity: '北京首都', depAirPort: 'PEK', arrCity: '昆明', arrAirPort: 'KMG', flightDate: '20261216', depTime: '23:30', arrTime: '01:20', cardType: '666' };
const body = { success: true, data: { flights: [row] } };
const request = (changes = {}) => ({ url: () => 'https://app.hnair.com/trip/flyPlus/rightsSearch', method: () => 'POST', postData: () => JSON.stringify({ data: query }), ...changes });
const response = (req: unknown, data: unknown = body, status = 200) => ({ request: () => req, status: () => status, json: async () => data });
const events = ['request', 'response', 'requestfailed', 'close', 'error'];
const clean = (page: EventEmitter) => events.forEach(name => expect(page.listenerCount(name)).toBe(0));
function run(deliver: (page: EventEmitter) => unknown, options = {}) {
  const page = new EventEmitter();
  const result = readSchedule(page, () => deliver(page), query, { timeoutMs: 100, ...options });
  return { page, result };
}

describe('explicit schedule strategy', () => {
  it.each([undefined, 'dom'])('keeps legacy DOM for %s', value => expect(scheduleStrategy(value)).toBe('dom'));
  it('opts into JSON', () => expect(scheduleStrategy('json')).toBe('json'));
  it.each(['', 'JSON', 'auto', 'typo'])('rejects invalid config %s', value => expect(() => scheduleStrategy(value)).toThrow('invalid_schedule_strategy'));
});

describe('public airport codes are matched by exact display name', () => {
  const airports = [{ displayName: '北京首都', code: 'PEK' }, { displayName: '北京大兴', code: 'PKX' }];
  const body = (airportList: unknown) => ({ success: true, data: { sortObj: { airportList } } });
  it('keeps city airports distinct without assuming IATA is visible in the UI', () => {
    expect(parseAirportCode(200, body(airports), '北京首都')).toBe('PEK');
    expect(parseAirportCode(200, body(airports), '北京大兴')).toBe('PKX');
    expect(() => parseAirportCode(200, body(airports), '北京')).toThrow('ambiguous_airport');
  });
  it('accepts repeated occurrences of the same exact airport', () => expect(parseAirportCode(200, body([airports[0], airports[0]]), '北京首都')).toBe('PEK'));
  it.each([undefined, null, {}, [{ displayName: '北京首都', code: ['PEK'] }], [{ displayName: '北京首都', code: 'PEK' }, { displayName: '北京首都', code: 'PKX' }]])('rejects unknown or ambiguous airport payload %j', values => {
    expect(() => parseAirportCode(200, body(values), '北京首都')).toThrow();
  });
  it.each([403, 429, 500])('rejects airport HTTP %s', status => expect(() => parseAirportCode(status, body(airports), '北京首都')).toThrow('invalid_airports'));
});

describe('strict schedule normalization', () => {
  it.each(['8L9988', 'Y87501', 'HU7382'])('preserves alphanumeric airline %s without inventing inventory', flightNo => {
    const result = parseSchedule(200, { success: true, data: { flights: [{ ...row, flightNo }] } }, query);
    const [mapped] = mapSchedule(result);
    expect(mapped.flightNo).toBe(flightNo);
    expect(mapped.origin).toBe('北京首都');
    expect(mapped.availableSeats).toBeUndefined();
    expect(mapped.departureTime!.toISOString()).toBe('2026-12-16T23:30:00.000Z');
    expect(mapped.arrivalTime!.toISOString()).toBe('2026-12-17T01:20:00.000Z');
  });
  it('maps exact card tokens and keeps different airports', () => {
    const result = parseSchedule(200, { success: true, data: { flights: [{ ...row, depCity: '北京大兴', depAirPort: 'PKX', cardType: '2666', depTime: '08:00', arrTime: '10:00' }, { ...row, depCity: '北京大兴', depAirPort: 'PKX', cardType: '666/2666' }] } }, { ...query, orig: 'PKX', rightsType: ['666', '2666'] });
    expect(mapSchedule(result).map(f => f.cardType)).toEqual(['2666权益卡航班', '666权益卡航班,2666权益卡航班']);
    expect(mapSchedule(result)[0].origin).toBe('北京大兴');
    expect(mapSchedule(result)[0].arrivalTime!.toISOString()).toBe('2026-12-16T10:00:00.000Z');
  });
  it('handles overnight year boundary', () => {
    const result = parseSchedule(200, { success: true, data: { flights: [{ ...row, flightDate: '20261231' }] } }, { ...query, fltDate: '20261231' });
    expect(mapSchedule(result)[0].arrivalTime!.toISOString()).toBe('2027-01-01T01:20:00.000Z');
  });
  it.each([{ success: true, data: { flights: [] } }, { success: false, errorCode: 'TP00009' }, { success: false, errorCode: 'TP00009', data: { flights: [] } }])('accepts an explicit empty response', data => {
    expect(parseSchedule(200, data, query)).toEqual([]);
  });
  it.each([
    ['contradictory empty', { success: false, errorCode: 'TP00009', data: { flights: [row] } }, 'invalid_schema'],
    ['unknown code with empty message', { success: false, errorCode: 'UNKNOWN', errorMessage: '暂时没有可预订的航班' }, 'business_failure'],
    ['signature rejection', { success: false, errorCode: 'E00001' }, 'business_failure'],
    ['risk rejection', { success: false, errorCode: 'E000163' }, 'business_failure'],
    ['missing success', { data: { flights: [] } }, 'business_failure'],
    ['missing data', { success: true }, 'invalid_schema'],
    ['null flights', { success: true, data: { flights: null } }, 'invalid_schema'],
    ['object flights', { success: true, data: { flights: {} } }, 'invalid_schema'],
  ])('rejects %s rather than treating it as empty', (_name, data, code) => expect(() => parseSchedule(200, data, query)).toThrow(code));
  it.each([
    { flightNo: '' }, { flightNo: 'H!7382' }, { depCity: '' }, { arrCity: ' ' }, { depAirPort: '' },
    { depAirPort: 'PKX' }, { flightDate: '20261217' }, { depTime: '25:10' }, { arrTime: null },
    { cardType: null }, { cardType: '2666' }, { cardType: '666/666' }, { cardType: '666,2666' },
  ])('rejects an entire query with any invalid row: %j', changes => {
    expect(() => parseSchedule(200, { success: true, data: { flights: [row, { ...row, ...changes }] } }, query)).toThrow('invalid_flight');
  });
  it.each([401, 403, 429, 500])('fails HTTP %s before considering the body', status => expect(() => parseSchedule(status, body, query)).toThrow('http_failure'));
});

describe('one browser request, one correlated schedule response', () => {
  it('ignores other requests, stale responses and preflight', async () => {
    const { page, result } = run(page => {
      for (const req of [request({ url: () => 'https://example.invalid/trip/flyPlus/rightsSearch' }), request({ method: () => 'OPTIONS' }), request({ postData: () => '{bad' }), request({ postData: () => JSON.stringify({ data: { ...query, orig: 'SHA' } }) }), request({ postData: () => JSON.stringify({ data: { ...query, rightsType: ['2666'] } }) })]) {
        page.emit('request', req); page.emit('response', response(req, { success: false }));
      }
      page.emit('response', response(request(), { success: false }));
      const req = request(); page.emit('request', req); page.emit('response', response(req));
    });
    expect(await result).toEqual([row]); clean(page);
  });
  it('rejects duplicate matching requests', async () => {
    const { page, result } = run(page => { page.emit('request', request()); page.emit('request', request()); });
    await expect(result).rejects.toThrow('ambiguous_query'); clean(page);
  });
  it.each([401, 403, 429, 500])('does not retry HTTP %s', async status => {
    let attempts = 0;
    const { page, result } = run(page => { attempts++; const req = request(); page.emit('request', req); page.emit('response', response(req, {}, status)); });
    await expect(result).rejects.toThrow('http_failure'); expect(attempts).toBe(1); clean(page);
  });
  it('does not leak untrusted decode errors or signed URLs', async () => {
    const { page, result } = run(page => {
      const req = request(); page.emit('request', req);
      page.emit('response', { ...response(req), json: async () => { throw new Error('https://example.invalid/?hnairSign=private'); } });
    });
    await expect(result).rejects.toThrow(/^invalid_json$/); clean(page);
  });
  it('covers a hung JSON decode with the same deadline', async () => {
    const { page, result } = run(page => { const req = request(); page.emit('request', req); page.emit('response', { ...response(req), json: () => new Promise(() => {}) }); }, { timeoutMs: 10 });
    await expect(result).rejects.toThrow('timeout'); clean(page);
  });
  it.each(['timeout', 'network_failure', 'page_closed', 'page_error', 'trigger_failure'])('fails %s and removes listeners', async code => {
    const { page, result } = run(page => {
      if (code === 'network_failure') { const req = request(); page.emit('request', req); page.emit('requestfailed', req); }
      if (code === 'page_closed') page.emit('close');
      if (code === 'page_error') page.emit('error', new Error('private'));
      if (code === 'trigger_failure') throw new Error('private');
    }, { timeoutMs: 10 });
    await expect(result).rejects.toThrow(code); clean(page);
  });
  it('cancels and cleans up', async () => {
    const controller = new AbortController();
    const { page, result } = run(() => controller.abort(), { signal: controller.signal });
    await expect(result).rejects.toThrow('aborted'); clean(page);
  });
  it('never queries on a pre-aborted signal', async () => {
    const controller = new AbortController(); controller.abort(); const trigger = jest.fn();
    const { page, result } = run(trigger, { signal: controller.signal });
    await expect(result).rejects.toThrow('aborted'); expect(trigger).not.toHaveBeenCalled(); clean(page);
  });
});
