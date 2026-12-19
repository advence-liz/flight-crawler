const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveWorkers, unitWorkers, e2eWorkers, pipelineEnabled } = require('./test-workers.cjs');

test('worker counts default below CPU count and respect safe caps', () => {
  assert.equal(resolveWorkers(undefined, { cap: 4, envName: 'X', cpus: 12 }), 4);
  assert.equal(resolveWorkers(undefined, { cap: 4, envName: 'X', cpus: 4 }), 3);
  assert.equal(resolveWorkers(undefined, { cap: 4, envName: 'X', cpus: 2 }), 1);
  assert.equal(resolveWorkers(undefined, { cap: 3, envName: 'X', cpus: 1 }), 1);
  assert.equal(unitWorkers({}, { cpus: 12 }), 4);
  assert.equal(e2eWorkers({}, { cpus: 12 }), 3);
});

test('worker environment overrides must be positive integers', () => {
  assert.equal(unitWorkers({ FLIGHT_UNIT_WORKERS: '6' }, { cpus: 4 }), 6);
  assert.equal(e2eWorkers({ FLIGHT_E2E_WORKERS: '2' }, { cpus: 12 }), 2);
  for (const value of ['0', '-1', '1.5', 'abc', ' 2', '']) {
    assert.throws(() => unitWorkers({ FLIGHT_UNIT_WORKERS: value }), /FLIGHT_UNIT_WORKERS must be a positive integer/);
    assert.throws(() => e2eWorkers({ FLIGHT_E2E_WORKERS: value }), /FLIGHT_E2E_WORKERS must be a positive integer/);
  }
});

test('local fast checks run contracts and non-browser units without browser or database services', () => {
  const { readFileSync } = require('node:fs');
  const { resolve } = require('node:path');
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8'));
  assert.equal(pkg.scripts['test:local'], 'node scripts/local-tests.cjs');
  const { localEnv, localTasks, notice } = require('./local-tests.cjs');
  assert.match(notice, /no browser, PostgreSQL/);
  assert.match(notice, /not a full pass/);
  const env = localEnv({
    PATH: '/bin', HOME: '/home', DEEPSEEK_API_KEY: 'secret', FLIGHT_MCP_QUOTA_DATABASE_URL: 'postgresql://hidden',
    PUPPETEER_EXECUTABLE_PATH: '/browser', FLIGHT_UNIT_WORKERS: '2', FLIGHT_E2E_WORKERS: '3',
  });
  assert.deepEqual(Object.keys(env).sort(), ['CRAWLER_ENABLED', 'DB_DATABASE', 'FLIGHT_IGNORE_ENV_FILE', 'FLIGHT_UNIT_WORKERS',
    'HOME', 'NODE_ENV', 'PATH', 'SHLVL', 'VITE_API_BASE_URL']);
  assert.equal(env.SHLVL, '1');
  assert.equal(env.DB_DATABASE, ':memory:');
  assert.equal(env.CRAWLER_ENABLED, 'false');
  assert.equal(env.FLIGHT_IGNORE_ENV_FILE, 'true');
  assert.equal(env.NODE_ENV, 'test');
  assert.equal(env.FLIGHT_UNIT_WORKERS, '2');
  const tasks = localTasks();
  assert.deepEqual(tasks.map(task => task.name).sort(), ['local-backend-unit', 'local-contracts']);
  const unit = tasks.find(task => task.name === 'local-backend-unit');
  assert.ok(unit.args.includes('jest.local.config.js'));
  const contracts = tasks.find(task => task.name === 'local-contracts');
  assert.equal(contracts.args[0], '--test');
  assert.ok(contracts.args.includes('backend/scripts/check-crawl-coverage.test.cjs'));
  assert.ok(contracts.args.includes('frontend/scripts/regression-coverage.test.cjs'));
  const args = tasks.flatMap(task => task.args);
  assert.ok(!args.some(arg => /smoke-|run-isolated-regression|test-hnair-json/.test(arg)));
});

test('pipeline defaults on high-core machines and supports explicit override', () => {
  assert.equal(pipelineEnabled({}, { cpus: 4 }), false);
  assert.equal(pipelineEnabled({}, { cpus: 7 }), false);
  assert.equal(pipelineEnabled({}, { cpus: 8 }), true);
  assert.equal(pipelineEnabled({}, { cpus: 12 }), true);
  assert.equal(pipelineEnabled({ FLIGHT_TEST_PIPELINE: '1' }, { cpus: 4 }), true);
  assert.equal(pipelineEnabled({ FLIGHT_TEST_PIPELINE: '0' }, { cpus: 12 }), false);
  assert.equal(pipelineEnabled({ FLIGHT_TEST_PIPELINE: 'true' }, { cpus: 4 }), true);
  assert.equal(pipelineEnabled({ FLIGHT_TEST_PIPELINE: 'false' }, { cpus: 12 }), false);
  for (const value of ['', 'yes', '2']) {
    assert.throws(() => pipelineEnabled({ FLIGHT_TEST_PIPELINE: value }, { cpus: 12 }), /FLIGHT_TEST_PIPELINE must be 1 or 0/);
  }
});
