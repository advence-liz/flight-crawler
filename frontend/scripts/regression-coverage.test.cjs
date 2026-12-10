const test = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const { browserSuites, assertDisposableDatabase, stepStatus } = require('./regression-coverage.cjs');

test('lists every browser smoke exactly once', () => {
  const expected = readdirSync(__dirname).filter(name => /^smoke-.*\.cjs$/.test(name)).sort();
  assert.deepEqual(browserSuites.map(([, file]) => file).sort(), expected);
  assert.equal(new Set(browserSuites.map(([name]) => name)).size, expected.length);
});

test('refuses shared databases, URL options, and remote hosts', () => {
  assert.equal(assertDisposableDatabase('postgresql://fixture@127.0.0.1:5432/flight_regression_test'),
    'postgresql://fixture@127.0.0.1:5432/flight_regression_test');
  for (const url of ['', 'postgresql://fixture@db.example/flight_regression_test', 'postgresql://fixture@127.0.0.1/postgres',
    'postgresql://fixture@127.0.0.1/flight_regression_test?host=db.example']) assert.throws(() => assertDisposableDatabase(url));
});

test('failed and unrun suites are never reported as passing', () => {
  assert.equal(stepStatus({status: 0}), 'passed');
  assert.equal(stepStatus({status: 1}), 'failed');
  assert.equal(stepStatus({status: null, signal: 'SIGTERM'}), 'failed');
  assert.equal(stepStatus({status: 0, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })}), 'failed');
  assert.equal(stepStatus({status: 0, signal: 'SIGTERM'}), 'failed');
  assert.equal(stepStatus(), 'not_run');
});
