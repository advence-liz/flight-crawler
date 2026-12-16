/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires -- Node regression harness. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const frontend = createRequire(resolve(__dirname, '../package.json'));
const ts = frontend('typescript');
function load(path, dependencies = {}) {
  const compiled = { exports: {} };
  runInNewContext(ts.transpileModule(readFileSync(resolve(__dirname, path), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText, { module: compiled, exports: compiled.exports, require: name => Object.hasOwn(dependencies, name) ? dependencies[name] : frontend(name) });
  return compiled.exports;
}
test('shows small CNY amounts without rounding a positive fee to free', () => {
  const { formatNanoCny } = load('../src/api/trip-cost.ts');
  assert.equal(formatNanoCny(2200000), '¥0.002200');
  assert.equal(formatNanoCny(0), '¥0.000000');
  assert.equal(formatNanoCny(1), '<¥0.000001');
  for (const invalid of [null, -1, NaN, Infinity, 1.5]) assert.equal(formatNanoCny(invalid), '—');
});
test('admin cost labels separate anonymous guests from ordinary accounts', () => {
  const { costActorLabel, costSourceLabel } = load('../src/api/trip-cost.ts');
  assert.match(costActorLabel('guest:12345678-aaaa-bbbb-cccc-1234567890ab'), /^游客 12345678…$/);
  assert.equal(costActorLabel('member-1234567890'), 'member-12345…');
  assert.equal(costSourceLabel('user', 'guest:12345678-aaaa-bbbb-cccc-1234567890ab'), '游客');
  assert.equal(costSourceLabel('user', 'member-123'), '用户');
  assert.equal(costSourceLabel('regression', 'trip-regression:1:1'), '回归测试');
});
test('unknown and pending question costs never look like a complete settled cost', () => {
  const { questionCostText } = load('../src/api/trip-cost.ts');
  assert.match(questionCostText({ estimatedNanoCny: 2200000, accountedNanoCny: 4400000, attempts: 2, status: 'settled' }), /本次估算 ¥0.002200.*2 次模型调用/);
  assert.match(questionCostText({ estimatedNanoCny: 0, accountedNanoCny: 2100000000, attempts: 1, status: 'unknown' }), /用量未确认/);
  assert.doesNotMatch(questionCostText({ estimatedNanoCny: 0, accountedNanoCny: 2100000000, attempts: 1, status: 'unknown' }), /本次估算 ¥0.000000/);
  assert.match(questionCostText({ estimatedNanoCny: 1000, accountedNanoCny: 2100000000, attempts: 2, status: 'pending' }), /结算中/);
  assert.equal(questionCostText(undefined), '');
});
test('summary renders settled-only average and discloses unconfirmed costs', () => {
  const React = frontend('react');
  const { renderToStaticMarkup } = frontend('react-dom/server');
  const helpers = load('../src/api/trip-cost.ts');
  const { CostSummaryDetails } = load('../src/components/TripCostStatistics.tsx', {
    '@/api/site-auth': {}, '@/api/trip-cost': helpers,
  });
  const data = { questionCount: 3, settledQuestionCount: 2, unknownQuestionCount: 1, pendingQuestionCount: 0,
    totalEstimatedNanoCny: 4400000, totalAccountedNanoCny: 2104400000, averageEstimatedNanoCny: 2200000 };
  const html = renderToStaticMarkup(React.createElement(CostSummaryDetails, { summary: data }));
  assert.match(html, /¥0.002200/); assert.match(html, /2 个已结算问题/); assert.match(html, /1 个问题用量未确认/);
  const empty = renderToStaticMarkup(React.createElement(CostSummaryDetails, { summary: { ...data, questionCount: 0, averageEstimatedNanoCny: null } }));
  assert.match(empty, /暂无已关联的问题记录/); assert.doesNotMatch(empty, /平均.*¥0.000000/);
});
test('financial components stay on admin routes and ordinary surfaces have no cost API', () => {
  const app = readFileSync(resolve(__dirname, '../src/App.tsx'), 'utf8');
  assert.match(app, /path="ai-settings" element=\{<AdminRoute><AiSettings \/><\/AdminRoute>\}/);
  assert.match(app, /path="user-management" element=\{<AdminRoute><UserManagement \/><\/AdminRoute>\}/);
  for (const file of ['../src/pages/Account.tsx', '../src/components/TripAgent.tsx', '../src/components/GuestTripAgent.tsx']) {
    assert.doesNotMatch(readFileSync(resolve(__dirname, file), 'utf8'), /getTripCosts|TripCostStatistics|questionCostText|formatNanoCny/);
  }
  assert.doesNotMatch(readFileSync(resolve(__dirname, '../src/api/site-auth.ts'), 'utf8'), /costs\/me|getOwnTripCosts/);
});
