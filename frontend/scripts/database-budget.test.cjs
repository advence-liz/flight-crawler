/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires -- Node frontend contract harness. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const frontend = createRequire(resolve(__dirname, '../package.json'));
const React = frontend('react');
const { renderToStaticMarkup } = frontend('react-dom/server');
const ts = frontend('typescript');
function load(file, overrides = {}, globals = {}) {
  const module = { exports: {} };
  runInNewContext(ts.transpileModule(readFileSync(resolve(__dirname, file), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText, { module, exports: module.exports, AbortController, AbortSignal, Error, ...globals,
    require: name => overrides[name] ?? (name.endsWith('.module.css') ? {} : frontend(name)) });
  return module.exports;
}
const { SiteRequestError } = load('../src/api/site-auth.ts');
const report = { at: '2026-12-13T08:00:00Z', status: 'ok', dryRun: true, targets: [
  { id: 'primary', roles: ['chat'], status: 'ok', skipped: false, threads: 3, checkpoints: 4, blobs: 5, writes: 6 },
] };
const summary = { enabled: true, scope: 'database-not-neon-project', limits: { budgetBytes: 1000, warningBytes: 700, criticalBytes: 900 },
  policy: { minAgeHours: 24, keepLatest: 2, maxThreads: 100, maxCheckpoints: 1000, schedule: 'daily' },
  platform: { compute: 'unavailable', egress: 'unavailable' }, databases: [
    { id: 'primary', roles: ['chat', 'usage', 'budget'], status: 'ok', sampledAt: '2026-12-13T08:00:00Z', bytes: 800,
      level: 'warning', tables: [{ schema: 'trip_chat', table: 'checkpoints', bytes: 400 }], history: [{ at: '2026-12-12T08:00:00Z', bytes: 750 }], growthBytesPerDay: 50, daysToBudget: 4 },
    { id: 'offline', roles: ['chat'], status: 'unavailable', level: 'unknown', tables: [], history: [] },
  ] };
function harness(api = {}) {
  const states = [], effects = [], refs = [], deps = [];
  let cursor = 0, effectCursor = 0, refCursor = 0;
  let buttons = [], confirmation;
  const fakeReact = { ...React, useState: initial => {
    const index = cursor++;
    if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
    return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
  }, useRef: initial => { const index = refCursor++; return refs[index] ??= { current: initial }; },
  useEffect: (fn, next) => { const index = effectCursor++; if (!deps[index] || next.some((v, i) => v !== deps[index][i])) { deps[index] = next; effects.push(fn); } } };
  const plain = tag => ({ children }) => React.createElement(tag, null, children);
  const antd = {
    Alert: ({ message, description }) => React.createElement('div', { role: 'alert' }, message, description),
    Button: props => { buttons.push(props); return React.createElement('button', { disabled: props.disabled }, props.children); },
    Spin: () => React.createElement('span', null, 'spinner'), Space: plain('div'), Card: ({ title, children }) => React.createElement('section', null, title, children),
    Tag: plain('span'), Modal: { confirm: options => { confirmation = options; } },
    Table: ({ columns, dataSource = [] }) => React.createElement('table', null, React.createElement('tbody', null, dataSource.map((row, i) => React.createElement('tr', { key: i }, columns.map((col, j) => React.createElement('td', { key: j }, col.render ? col.render(row[col.dataIndex], row) : row[col.dataIndex])))))),
  };
  let cleared = false, destination;
  const Page = load('../src/pages/DatabaseBudget.tsx', { react: fakeReact, antd,
    '@/api/site-auth': { ...api, SiteRequestError },
    '@/hooks/useSiteSession': { useAccountPage: () => ({ accountSession: { clearSession: () => { cleared = true; } } }) },
    'react-router-dom': { useNavigate: () => path => { destination = path; } },
  }).default;
  return { render() { cursor = effectCursor = refCursor = 0; buttons = []; return renderToStaticMarkup(Page()); },
    async settle() { for (const effect of effects.splice(0)) effect(); await new Promise(resolve => setImmediate(resolve)); },
    click(text) { const button = buttons.find(b => b.children === text); assert.ok(button, text); assert.ok(!button.disabled, text); return button.onClick(); },
    disabled(text) { const button = buttons.find(b => b.children === text); assert.ok(button, text); return !!button.disabled; },
    get confirmation() { return confirmation; }, get cleared() { return cleared; }, get destination() { return destination; } };
}
test('database requests use exact same-origin contract and preserve missing metrics', async () => {
  const calls = [];
  const api = load('../src/api/site-auth.ts', {}, { fetch: async (url, options) => { calls.push([url, options]); return Response.json(calls.length === 1 ? summary : report); } });
  const result = await api.getDatabaseBudget();
  assert.equal(result.databases[1].bytes, undefined);
  await api.cleanupDatabaseCheckpoints({ mode: 'preview' });
  await api.cleanupDatabaseCheckpoints({ mode: 'apply', confirm: 'prune-checkpoints' });
  assert.deepEqual(calls.map(([url]) => url), ['/api/admin/database-budget', '/api/admin/database-budget/checkpoints', '/api/admin/database-budget/checkpoints']);
  assert.equal(calls[0][1].method, 'GET'); assert.equal(calls[0][1].body, undefined);
  assert.deepEqual(calls.slice(1).map(([, o]) => JSON.parse(o.body)), [{ mode: 'preview' }, { mode: 'apply', confirm: 'prune-checkpoints' }]);
  for (const [, options] of calls) { assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store'); assert.equal(options.headers?.Authorization, undefined); }
});
test('lazy route and navigation are administrator-only', () => {
  const app = readFileSync(resolve(__dirname, '../src/App.tsx'), 'utf8');
  assert.match(app, /lazy\(\(\) => import\('\.\/pages\/DatabaseBudget'\)\)/);
  assert.match(app, /path="database-budget" element=\{<AdminRoute><DatabaseBudget \/><\/AdminRoute>\}/);
  assert.match(readFileSync(resolve(__dirname, '../src/components/Layout.tsx'), 'utf8'), /key: '\/database-budget'[^\n]+adminOnly: true/);
});
test('loading, unknown metrics and scope are explicit; GET never cleans up', async () => {
  let gets = 0;
  const h = harness({ getDatabaseBudget: async () => { gets++; return summary; }, cleanupDatabaseCheckpoints: () => assert.fail('GET must not clean up') });
  assert.match(h.render(), /正在读取数据库/); await h.settle();
  const html = h.render();
  assert.equal(gets, 1); assert.match(html, /PostgreSQL/); assert.match(html, /Neon 项目/); assert.match(html, /实际账单/);
  assert.match(html, /CU-hours/); assert.match(html, /Usage/); assert.match(html, /UNKNOWN/);
  assert.match(html, /offline/); assert.match(html, /不可用/); assert.match(html, /警告/); assert.match(html, /800 B/);
  assert.match(html, /trip_chat/); assert.match(html, /2026-12-13/); assert.match(html, /预测/);
  assert.doesNotMatch(readFileSync(resolve(__dirname, '../src/pages/DatabaseBudget.tsx'), 'utf8'), /setInterval|setTimeout|\?\?\s*0|\|\|\s*0/);
  h.click('刷新'); h.render(); await h.settle(); assert.equal(gets, 2);
});
test('read errors do not masquerade as healthy zero usage and manual refresh recovers', async () => {
  let fail = true;
  const h = harness({ getDatabaseBudget: async () => { if (fail) throw new Error('offline'); return summary; } });
  h.render(); await h.settle(); assert.match(h.render(), /读取失败/); assert.doesNotMatch(h.render(), /800 B/);
  fail = false; h.click('刷新'); h.render(); await h.settle(); assert.match(h.render(), /800 B/);
});
test('preview is required, apply is sent only from explicit confirmation, and no automatic refresh', async () => {
  const calls = [];
  const h = harness({ getDatabaseBudget: async () => summary, cleanupDatabaseCheckpoints: async input => { calls.push(JSON.parse(JSON.stringify(input))); return { ...report, dryRun: input.mode === 'preview' }; } });
  h.render(); await h.settle(); h.render();
  h.click('预览清理'); await h.settle(); const html = h.render();
  assert.match(html, /24 小时/); assert.match(html, /最新 2/); assert.match(html, /业务历史/); assert.match(html, /金额账本/); assert.match(html, /个人偏好/); assert.match(html, /stream tombstones/);
  assert.deepEqual(calls, [{ mode: 'preview' }]);
  h.click('确认执行清理'); assert.equal(calls.length, 1); assert.ok(h.confirmation);
  await h.confirmation.onOk(); h.render();
  assert.deepEqual(calls, [{ mode: 'preview' }, { mode: 'apply', confirm: 'prune-checkpoints' }]);
  assert.match(h.render(), /执行结果/);
});
test('preview failure leaves apply unavailable and explains uncertain cleanup outcome', async () => {
  const h = harness({ getDatabaseBudget: async () => summary, cleanupDatabaseCheckpoints: async () => { throw new Error('timeout'); } });
  h.render(); await h.settle(); h.render(); h.click('预览清理'); await h.settle();
  assert.match(h.render(), /清理请求失败/); assert.equal(h.confirmation, undefined);
});
test('401 clears shared session and redirects rather than retaining administrator data', async () => {
  const h = harness({ getDatabaseBudget: async () => { throw new SiteRequestError(401, 'expired'); } });
  h.render(); await h.settle(); h.render(); assert.equal(h.cleared, true); assert.equal(h.destination, '/account');
});
test('missing bytes override ok status and disabled maintenance cannot preview', async () => {
  const h = harness({ getDatabaseBudget: async () => ({ ...summary, enabled: false, databases: [{ ...summary.databases[0], bytes: undefined, level: 'ok' }] }) });
  h.render(); await h.settle(); const html = h.render();
  assert.match(html, /当前存储：不可用/); assert.match(html, /状态：未知/); assert.doesNotMatch(html, /状态：正常/);
  assert.equal(h.disabled('预览清理'), true); assert.equal(h.disabled('确认执行清理'), true);
});
test('partial preview shows unavailable targets; all skipped cannot apply', async () => {
  const h = harness({ getDatabaseBudget: async () => summary, cleanupDatabaseCheckpoints: async () => ({ ...report, status: 'partial', targets: [{ ...report.targets[0], status: 'unavailable', skipped: true, checkpoints: 0 }] }) });
  h.render(); await h.settle(); h.render(); h.click('预览清理'); await h.settle();
  const html = h.render(); assert.match(html, /部分完成/); assert.match(html, /不可用 \/ 跳过/); assert.equal(h.disabled('确认执行清理'), true);
});
test('cleanup diagnostics show bounded candidate and skip counts in the existing result table', async () => {
  const diagnostics = { candidateThreads: 7, inspectedThreads: 6, inspectedCheckpoints: 10008,
    busyThreads: 1, malformedThreads: 1, unsupportedThreads: 2, oversizedThreads: 1, noEligibleThreads: 1, deferredThreads: 0 };
  const h = harness({ getDatabaseBudget: async () => ({ ...summary, databases: [], lastCleanup: {
    ...report, targets: [{ ...report.targets[0], checkpoints: 0, diagnostics }],
  } }) });
  h.render(); await h.settle(); const html = h.render();
  for (const text of ['候选线程：7', '已检查线程：6', '已检查 checkpoint：10,008', '忙碌：1', '格式异常：1', '不支持：2', '超大：1', '无可删项：1', '批次上限暂缓：0']) assert.ok(html.includes(text), text);
  assert.equal((html.match(/<td>/g) || []).length, 7);
});
test('global skips explain why candidates are unknown, and failed or legacy targets do not invent diagnostics', async () => {
  for (const [reason, text] of [['busy', '维护锁忙碌'], ['missing-tables', 'checkpoint 表缺失']]) {
    const h = harness({ getDatabaseBudget: async () => ({ ...summary, lastCleanup: {
      ...report, targets: [{ ...report.targets[0], skipped: true, diagnostics: { passSkipReason: reason } }],
    } }) });
    h.render(); await h.settle(); const html = h.render();
    assert.ok(html.includes(text)); assert.doesNotMatch(html, /候选线程：0|已检查线程：0/);
  }
  for (const target of [report.targets[0], { ...report.targets[0], status: 'unavailable', diagnostics: { candidateThreads: 0, inspectedThreads: 0 } }]) {
    const h = harness({ getDatabaseBudget: async () => ({ ...summary, lastCleanup: { ...report, targets: [target] } }) });
    h.render(); await h.settle(); assert.doesNotMatch(h.render(), /候选线程：|已检查线程：/);
  }
});
test('cancel never applies; apply failure requires a new preview', async () => {
  const calls = [];
  const h = harness({ getDatabaseBudget: async () => summary, cleanupDatabaseCheckpoints: async input => {
    calls.push(input.mode); if (input.mode === 'apply') throw new Error('timeout'); return report;
  } });
  h.render(); await h.settle(); h.render(); h.click('预览清理'); await h.settle(); h.render();
  h.click('确认执行清理'); h.confirmation.onCancel(); h.render(); assert.deepEqual(calls, ['preview']);
  h.click('确认执行清理'); await h.confirmation.onOk(); const html = h.render();
  assert.match(html, /可能已经生效/); assert.equal(h.disabled('确认执行清理'), true); assert.deepEqual(calls, ['preview', 'apply']);
});
test('cleanup expiration clears metrics and navigates to account', async () => {
  const h = harness({ getDatabaseBudget: async () => summary, cleanupDatabaseCheckpoints: async () => { throw new SiteRequestError(401, 'expired'); } });
  h.render(); await h.settle(); h.render(); h.click('预览清理'); await h.settle();
  assert.doesNotMatch(h.render(), /800 B/); assert.equal(h.cleared, true); assert.equal(h.destination, '/account');
});
test('uses configured cleanup age and namespace policy, and respects disabled pruning', async () => {
  const custom = { ...summary, policy: { ...summary.policy, enabled: true, minAgeHours: 72, keepLatest: 4 } };
  const h = harness({ getDatabaseBudget: async () => custom, cleanupDatabaseCheckpoints: async () => report });
  h.render(); await h.settle(); h.render(); h.click('预览清理'); await h.settle();
  const html = h.render(); assert.match(html, /超过 72 小时/); assert.match(html, /最新 4/);
  h.click('确认执行清理'); assert.match(h.confirmation.content, /72 小时/); assert.match(h.confirmation.content, /最新 4/);
  const off = harness({ getDatabaseBudget: async () => ({ ...summary, policy: { ...summary.policy, enabled: false } }) });
  off.render(); await off.settle(); off.render(); assert.equal(off.disabled('预览清理'), true);
});

test('pending preview rejects duplicates and refresh invalidates old previews', async () => {
  let finish, calls = 0;
  const h = harness({ getDatabaseBudget: async () => summary, cleanupDatabaseCheckpoints: () => { calls++; return new Promise(resolve => { finish = resolve; }); } });
  h.render(); await h.settle(); h.render(); h.click('预览清理'); h.click('预览清理'); h.render();
  assert.equal(calls, 1); assert.equal(h.disabled('刷新'), true); assert.equal(h.disabled('确认执行清理'), true);
  finish(report); await h.settle(); h.render(); assert.equal(h.disabled('确认执行清理'), false);
  h.click('刷新'); h.render(); await h.settle(); h.render(); assert.equal(h.disabled('确认执行清理'), true);
});
