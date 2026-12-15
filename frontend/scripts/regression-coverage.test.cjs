const test = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync, readFileSync, existsSync } = require('node:fs');
const { resolve } = require('node:path');
const {
  browserSuites, browserSuiteRequirementsFor, regressionContractTests,
  assertDisposableDatabase, stepStatus,
} = require('./regression-coverage.cjs');

test('lists every browser smoke exactly once', () => {
  const expected = readdirSync(__dirname).filter(name => /^smoke-.*\.cjs$/.test(name)).sort();
  assert.deepEqual(browserSuites.map(([, file]) => file).sort(), expected);
  assert.equal(new Set(browserSuites.map(([name]) => name)).size, expected.length);
});

test('declares build, database and shared-database requirements for every suite', () => {
  for (const [name] of browserSuites) {
    const requirements = browserSuiteRequirementsFor(name);
    assert.equal(typeof requirements.needsBackend, 'boolean');
    assert.equal(typeof requirements.needsDatabase, 'boolean');
    if (requirements.needsDatabase) assert.equal(requirements.needsBackend, true, `${name}: database suites need backend build`);
    if (requirements.group) {
      assert.equal(requirements.group, 'shared-pg');
      assert.equal(requirements.needsDatabase, true);
    }
  }
  assert.deepEqual(browserSuites.filter(([name]) => browserSuiteRequirementsFor(name).group === 'shared-pg').map(([name]) => name).sort(),
    ['database-budget', 'history-retention', 'trip-costs-ui']);
  assert.throws(() => browserSuiteRequirementsFor('missing-suite'), /Unknown browser suite/);
});

test('every browser smoke binds an ephemeral port and avoids shared fixed temp paths', () => {
  for (const [name, file] of browserSuites) {
    const source = readFileSync(resolve(__dirname, file), 'utf8');
    assert.match(source, /port:\s*0\b|\.listen\(0\b/, `${name}: must use an ephemeral port`);
    assert.doesNotMatch(source, /\bport:\s*[1-9]\d*\b|\.listen\([1-9]\d*\b/, `${name}: must not bind a fixed port`);
    assert.doesNotMatch(source, /['"]\/tmp\/[^'"]+['"]/, `${name}: must not use a shared /tmp path`);
  }
});

test('regression contract test catalog points at existing files', () => {
  const root = resolve(__dirname, '../..');
  assert.equal(new Set(regressionContractTests).size, regressionContractTests.length);
  for (const file of regressionContractTests) assert.ok(existsSync(resolve(root, file)), `Missing contract test: ${file}`);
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
