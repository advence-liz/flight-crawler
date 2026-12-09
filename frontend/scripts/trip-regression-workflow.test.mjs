import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../../.github/workflows/trip-regression.yml', import.meta.url), 'utf8');
const script = workflow.split("node --input-type=module <<'JS'\n")[1].split('\n          JS')[0].replace(/^\s*import assert[^\n]+\n/, '');
const execute = new (Object.getPrototypeOf(async () => {}).constructor)('assert', 'process', 'fetch', 'console', 'setTimeout', script);
const token = 'test-token-not-for-logging';
const env = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example.test/token', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token', TRIP_REGRESSION_SUITE: 'late-return' };
const json = (status, data = {}) => new Response(JSON.stringify(data), { status });

function run(handler, suite = 'late-return') {
  const calls = [];
  const output = [];
  const result = execute(assert, { env: { ...env, TRIP_REGRESSION_SUITE: suite } }, async (target, options = {}) => {
    const url = new URL(target);
    const label = `${options.method || 'GET'} ${url.pathname}`;
    calls.push(label);
    return handler(label, options, calls);
  }, { log: message => output.push(message), error: message => output.push(message) }, resolve => resolve());
  return { calls, output, result };
}

const root = '/api/routes/ai-trip/regression';
const prelude = (label, options) => {
  if (label === 'GET /token') return json(200, { value: token });
  if (label === `GET ${root}` && !options.headers) return json(401);
  if (label === 'GET /api/routes/ai-trip/conversation') return json(401);
};

test('runs all three suites to completion and cleans their isolated history', async () => {
  assert.match(workflow, /- answer-first/);
  for (const suite of ['', 'dates', 'answer-first']) {
    const dates = suite === 'dates';
    const answerFirst = suite === 'answer-first';
    const steps = dates ? ['weekend', 'relative-date'] : answerFirst ? ['candidates', 'candidate-follow-up', 'clear-requirements'] : ['first', 'follow-up'];
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const turns = [];
    const { result, calls, output } = run((label, options) => {
      const early = prelude(label, options);
      if (early) return early;
      if (label === `GET ${root}`) return json(200, { sessionId, turns });
      if (label === `DELETE ${root}`) {
        turns.length = 0;
        return new Response(null, { status: 204 });
      }
      const step = steps[turns.length];
      assert.equal(label, `POST ${root}/${step}`);
      turns.push(step);
      if (step === 'clear-requirements') return json(200, { cleared: true });
      const follow = turns.length === 2;
      const criteria = { startDate: dates && follow ? '2026-12-05' : '2026-12-04', endDate: dates && follow ? '2026-12-06' : '2026-12-17',
        origin: dates ? '深圳' : '上海浦东', card: dates ? null : '666', destination: null, maxTransfers: 0 };
      const coverage = 'full';
      if (dates) return json(200, { criteria, coverage, cardCount: follow ? 0 : 3, expectedCards: follow ? 0 : 3 });
      if (follow) criteria.returnDepartAfter = '14:00';
      if (follow && answerFirst) criteria.excludeDestinations = [];
      return json(200, { criteria, coverage, results: [{ outboundSegments: 1, returnDeparture: '2026-12-12T14:10:00.000Z' }],
        ...(answerFirst && { unverifiedConstraints: ['全程不下雨', '住宿每晚不超过500元'] }) });
    }, suite);
    await result;
    assert.deepEqual(calls.filter(call => call.startsWith('POST ')), steps.map(step => `POST ${root}/${step}`));
    assert.deepEqual(calls.slice(-2), [`DELETE ${root}`, `GET ${root}`]);
    assert(output.some(line => line.includes(`verified ${suite || 'late-return'}:`)));
  }
});

const answerFirstReply = follow => ({ criteria: { origin: '上海浦东', destination: null, startDate: '2026-12-04', endDate: '2026-12-17',
  card: '666', maxTransfers: 0, minStayHours: null, ...(follow && { returnDepartAfter: '14:00' }) }, coverage: 'full',
  results: [{ outboundSegments: 1, returnDeparture: '2026-12-12T14:10:00.000Z' }], unverifiedConstraints: ['不下雨', '酒店每晚500元以内'] });

test('rejects malformed answer-first requirements before paying for a follow-up and still cleans history', async () => {
  for (const pending of [null, [], ['酒店每晚500元以内'], ['不下雨', '酒店便宜'], ['不下雨', 500]]) {
    const { calls, result } = run((label, options) => {
      const early = prelude(label, options);
      if (early) return early;
      if (label === `GET ${root}`) return json(200, { sessionId: '00000000-0000-4000-8000-000000000001', turns: calls.includes(`DELETE ${root}`) ? [] : calls.includes(`POST ${root}/candidates`) ? ['candidates'] : [] });
      if (label === `DELETE ${root}`) return new Response(null, { status: 204 });
      assert.equal(label, `POST ${root}/candidates`);
      return json(200, { ...answerFirstReply(false), unverifiedConstraints: pending });
    }, 'answer-first');
    await assert.rejects(result, /unverified|weather|hotel/i);
    assert.deepEqual(calls.filter(call => call.startsWith('POST ')), [`POST ${root}/candidates`]);
    assert.deepEqual(calls.slice(-2), [`DELETE ${root}`, `GET ${root}`]);
  }
});

test('rejects answer-first follow-ups that change other criteria or lose pending requirements', async () => {
  for (const patch of [{ criteria: { ...answerFirstReply(true).criteria, minStayHours: 36 } }, { unverifiedConstraints: ['天气晴朗', '酒店每晚500元以内'] }]) {
    const turns = [];
    const { calls, result } = run((label, options) => {
      const early = prelude(label, options);
      if (early) return early;
      if (label === `GET ${root}`) return json(200, { sessionId: '00000000-0000-4000-8000-000000000001', turns });
      if (label === `DELETE ${root}`) { turns.length = 0; return new Response(null, { status: 204 }); }
      if (label === `POST ${root}/candidates`) { turns.push('candidates'); return json(200, answerFirstReply(false)); }
      assert.equal(label, `POST ${root}/candidate-follow-up`);
      turns.push('candidate-follow-up');
      return json(200, { ...answerFirstReply(true), ...patch });
    }, 'answer-first');
    await assert.rejects(result);
    assert(!calls.includes(`POST ${root}/clear-requirements`));
    assert.deepEqual(calls.slice(-2), [`DELETE ${root}`, `GET ${root}`]);
  }
});

test('does not retry any paid answer-first step when it fails', async () => {
  const steps = ['candidates', 'candidate-follow-up', 'clear-requirements'];
  for (const failed of steps) {
    const turns = [];
    const { calls, result } = run((label, options) => {
      const early = prelude(label, options);
      if (early) return early;
      if (label === `GET ${root}`) return json(200, { sessionId: '00000000-0000-4000-8000-000000000001', turns });
      if (label === `DELETE ${root}`) { turns.length = 0; return new Response(null, { status: 204 }); }
      const step = steps[turns.length];
      assert.equal(label, `POST ${root}/${step}`);
      if (step === failed) return json(503);
      turns.push(step);
      return json(200, answerFirstReply(step === 'candidate-follow-up'));
    }, 'answer-first');
    await assert.rejects(result, /HTTP 503/);
    assert.equal(calls.filter(call => call === `POST ${root}/${failed}`).length, 1);
    assert.deepEqual(calls.slice(-2), [`DELETE ${root}`, `GET ${root}`]);
  }
});

test('retries only bounded transient preflight failures and names the failing stage', async () => {
  const { calls, result } = run((label, options, seen) => {
    if (label === 'GET /token' && seen.length === 1) throw new DOMException('secret detail', 'TimeoutError');
    if (label === `GET ${root}`) return json(503);
    return prelude(label, options);
  });
  await assert.rejects(result, { message: /public regression entry.*HTTP 503/ });
  assert.deepEqual(calls, ['GET /token', 'GET /token', `GET ${root}`, `GET ${root}`]);
});

test('never retries a paid POST and preserves its diagnostic if cleanup also fails', async () => {
  const { calls, output, result } = run((label, options) => {
    if (label === `POST ${root}/first`) return json(429, { message: 'Regression daily limit reached' });
    if (label === `DELETE ${root}`) return json(503, { message: token });
    return prelude(label, options) ?? json(200, { turns: [] });
  });
  await assert.rejects(result, { message: /regression daily limit/i });
  assert.equal(calls.filter(call => call === `POST ${root}/first`).length, 1);
  assert.equal(calls.filter(call => call === `DELETE ${root}`).length, 1);
  assert(output.some(line => /cleanup.*HTTP 503/i.test(line)));
  assert(!output.filter(line => !line.startsWith('::add-mask::')).some(line => line.includes(token)));
});

test('distinguishes model budget, absent fixture, and regression assertion failures', async () => {
  for (const [status, body, expected] of [
    [429, { code: 'TRIP_AI_DAILY_BUDGET' }, /model budget/i],
    [422, {}, /no usable flight fixture/i],
    [409, {}, /regression assertion/i],
  ]) {
    const { result } = run((label, options) => {
      if (label === `POST ${root}/first`) return json(status, body);
      if (label === `DELETE ${root}`) return new Response(null, { status: 204 });
      return prelude(label, options) ?? json(200, { turns: [] });
    });
    await assert.rejects(result, { message: expected });
  }
});
