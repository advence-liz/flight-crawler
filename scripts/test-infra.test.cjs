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
