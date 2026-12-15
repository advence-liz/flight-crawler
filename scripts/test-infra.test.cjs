const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveWorkers, unitWorkers, e2eWorkers } = require('./test-workers.cjs');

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
