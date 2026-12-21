const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const frontend = createRequire(resolve(__dirname, '../package.json'));
const { transpileModule, ModuleKind } = frontend('typescript');

const source = readFileSync(resolve(__dirname, '../src/utils/share.ts'), 'utf8');
const { outputText } = transpileModule(source, {
  compilerOptions: { module: ModuleKind.CommonJS, target: 'ES2020' },
});
const compiled = { exports: {} };
runInNewContext(outputText, {
  module: compiled, exports: compiled.exports, require: frontend,
  URL, URLSearchParams, TextEncoder, TextDecoder, btoa, atob,
});
const { buildHashShareUrl, compactShareParams, normalizeShareParams } = compiled.exports;

const BASE = 'https://flight-crawler-frontend.onrender.com/';

function queryOf(url) {
  return new URL(url).hash.split('?')[1] || '';
}

function normalized(url) {
  return Object.fromEntries(normalizeShareParams(new URLSearchParams(queryOf(url))));
}

const planner = {
  tab: 'plan',
  origin: '上海',
  destination: '北京',
  departureDate: '2026-12-01',
  departureDateEnd: '2026-12-02',
  returnDate: '2026-12-05',
  returnDateEnd: '2026-12-07',
  maxTransfers: '0',
  flightType: '666权益卡航班',
  sortBy: 'stay',
  maxStayDays: '7',
};

test('compact planner share link is much shorter, ASCII-only, and round-trips every selection', () => {
  const legacyQuery = new URLSearchParams(planner).toString();
  const legacy = `${BASE}#/route-planner?${legacyQuery}`;
  const compact = buildHashShareUrl('/route-planner', planner, BASE);
  const compactQuery = queryOf(compact);

  assert.ok(compact.length < legacy.length * 0.65, `expected compact link to be under 65% of legacy length: ${compact.length} vs ${legacy.length}`);
  assert.ok(!compactQuery.includes('%E'), 'compact link must not percent-encode CJK city names');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(compactQuery)), {
    t: 'plan',
    o: '.5LiK5rW3',
    d: '.5YyX5Lqs',
    a: '261201',
    b: '261202',
    c: '261205',
    e: '261207',
    x: '0',
    f: '666',
    s: 'stay',
    m: '7',
  });
  assert.deepEqual(normalized(compact), planner);
});

test('legacy long share links keep working without any rewrite', () => {
  const legacy = `${BASE}#/route-planner?${new URLSearchParams(planner).toString()}`;
  assert.deepEqual(normalized(legacy), planner);
  const destination = 'https://flight-crawler-frontend.onrender.com/#/destination?origin=%E4%B8%8A%E6%B5%B7&departureDate=2026-12-03&departureDateEnd=2026-12-09&flightType=2666%E6%9D%83%E7%9B%8A%E5%8D%A1%E8%88%AA%E7%8F%AD';
  assert.deepEqual(normalized(destination), {
    origin: '上海', departureDate: '2026-12-03', departureDateEnd: '2026-12-09', flightType: '2666权益卡航班',
  });
});

test('destination and map params use compact keys and arbitrary city names round-trip', () => {
  const destination = buildHashShareUrl('/destination', {
    origin: '林芝米林',
    departureDate: '2026-12-03',
    departureDateEnd: '2026-12-09',
    flightType: '2666权益卡航班',
  }, BASE);
  assert.deepEqual(normalized(destination), {
    origin: '林芝米林', departureDate: '2026-12-03', departureDateEnd: '2026-12-09', flightType: '2666权益卡航班',
  });
  const map = buildHashShareUrl('/flight-map', {
    origin: '上海虹桥',
    departureDate: '2026-12-03',
    departureDateEnd: '2026-12-09',
    flightType: '2666权益卡航班',
    viewMode: 'return',
  }, BASE);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(queryOf(map))).v, 'return');
  assert.deepEqual(normalized(map), {
    origin: '上海虹桥', departureDate: '2026-12-03', departureDateEnd: '2026-12-09',
    flightType: '2666权益卡航班', viewMode: 'return',
  });
  const allCards = buildHashShareUrl('/route-planner', { ...planner, flightType: '全部' }, BASE);
  assert.equal(normalized(allCards).flightType, '全部');
});

test('compact params tolerate legacy values, explicit legacy precedence, and malformed input', () => {
  const both = new URLSearchParams('origin=上海&o=.5YyX5Lqs&a=261201');
  assert.deepEqual(Object.fromEntries(normalizeShareParams(both)), { origin: '上海', departureDate: '2026-12-01' });
  const malformed = normalizeShareParams(new URLSearchParams('o=.%%%&a=999999'));
  assert.doesNotThrow(() => malformed.toString());
  assert.equal(malformed.get('origin'), '.%%%');
  assert.equal(malformed.get('departureDate'), '999999');
  assert.ok(compactShareParams({ origin: '上海', destination: '', count: 0 }).has('o'));
  assert.ok(!compactShareParams({ origin: '上海', destination: '', count: 0 }).has('d'));
  assert.equal(compactShareParams({ count: 0 }).get('count'), '0');
});

test('buildHashShareUrl clears unrelated search and hash state while keeping the current origin', () => {
  const url = buildHashShareUrl('/destination', { origin: '北京' }, 'https://example.test/path?token=remove#/old?x=1');
  assert.equal(new URL(url).search, '');
  assert.equal(new URL(url).origin, 'https://example.test');
  assert.equal(new URL(url).hash, '#/destination?o=.5YyX5Lqs');
});
