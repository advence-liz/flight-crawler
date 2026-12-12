const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const ts = require('typescript');
const vm = require('node:vm');
const source = readFileSync(resolve(__dirname, '../src/analytics/pageview.ts'), 'utf8');
const context = { exports: {}, URL };
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, context);
const { createPageviewTracker } = context.exports;
function setup(overrides = {}) {
  const events = []; let next = 0; const values = new Map();
  const config = { production: true, hostname: 'flights.example.test', doNotTrack: null,
    storage: { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) },
    uuid: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`, referrer: 'https://search.example.test/search?q=private#secret',
    send: async event => { events.push(event); }, ...overrides };
  return { tracker: createPageviewTracker(config), events, config, values };
}
(async () => {
  const normal = setup();
  normal.tracker('/'); normal.tracker('/'); normal.tracker('/destination');
  normal.tracker('/route-planner'); normal.tracker('/guide'); normal.tracker('/guide');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(normal.events.length, 3, 'StrictMode and root alias do not duplicate pageviews');
  assert.deepEqual(normal.events.map(event => event.path), ['/destination', '/route-planner', '/guide']);
  assert.equal(new Set(normal.events.map(event => event.visitorId)).size, 1);
  assert.equal(new Set(normal.events.map(event => event.eventId)).size, 3);
  assert.equal(normal.events[0].referrer, 'search.example.test', 'only referrer hostname leaves browser');
  assert.equal(normal.events[1].referrer, '', 'internal navigation is direct, not another acquisition');
  for (const config of [{ production: false }, { hostname: 'localhost' }, { hostname: '127.0.0.1' },
    { hostname: '[::1]' }, { doNotTrack: '1' }, { doNotTrack: 'yes' }]) {
    const disabled = setup(config); disabled.tracker('/guide'); assert.equal(disabled.events.length, 0);
  }
  const aliases = setup();
  const { matchRoutes } = require('react-router-dom');
  for (const path of ['/Guide', '/guide/', '/GUIDE//']) {
    assert.ok(matchRoutes([{ path: '/guide' }], path), `${path} is a valid React Router page`);
    aliases.tracker(path);
  }
  assert.equal(aliases.events.length, 1, 'valid path aliases count once under their canonical page');
  assert.equal(aliases.events[0].path, '/guide');
  const privateRoutes = setup();
  for (const path of ['/analytics', '/user-management', '/unknown', '/guide?email=private', '/guide#secret']) privateRoutes.tracker(path);
  assert.equal(privateRoutes.events.length, 0, 'unknown/private/query paths never sent');
  privateRoutes.tracker('/guide'); privateRoutes.tracker('/analytics'); privateRoutes.tracker('/guide');
  assert.equal(privateRoutes.events.length, 2, 'returning from excluded route counts a new view');
  const blocked = setup({ storage: { getItem() { throw Error('blocked'); }, setItem() { throw Error('blocked'); } } });
  blocked.tracker('/guide'); blocked.tracker('/account');
  assert.equal(blocked.events.length, 2); assert.equal(blocked.events[0].visitorId, blocked.events[1].visitorId);
  const sameBrowser = setup({ storage: normal.config.storage }); sameBrowser.tracker('/guide');
  assert.equal(sameBrowser.events[0].visitorId, normal.events[0].visitorId, 'visitor persists across reloads');
  const attempts = []; const failed = setup({ send: async event => { attempts.push(event); throw Error('offline'); } });
  failed.tracker('/guide'); failed.tracker('/guide');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts.length, 2, 'retry is bounded'); assert.strictEqual(attempts[0], attempts[1], 'retry retains event ID');
  const inflight = []; const saturated = setup({ send: event => { inflight.push(event); return new Promise(() => {}); } });
  for (let index = 0; index < 30; index++) saturated.tracker(index % 2 ? '/guide' : '/account');
  assert.equal(inflight.length, 4, 'concurrency is bounded without accumulating a queue');
  const localSource = setup({ referrer: 'https://flights.example.test/#/account?private=true' }); localSource.tracker('/guide');
  assert.equal(localSource.events[0].referrer, '');
  const invalidSource = setup({ referrer: 'javascript:private' }); invalidSource.tracker('/guide'); assert.equal(invalidSource.events[0].referrer, '');
  console.log('PASS analytics tracker: deduplication, reload UV, route privacy, DNT, development, blocked storage, bounded retry');
})().catch(error => { console.error(error); process.exitCode = 1; });
