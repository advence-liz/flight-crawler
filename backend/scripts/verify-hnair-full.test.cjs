const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs, progress } = require('./verify-hnair-full.cjs');
const root = path.resolve(__dirname, '../..');

test('requires explicit live opt-in and rejects default execution before loading a crawler', () => {
  assert.throws(() => parseArgs([]), /Usage/);
  const result = spawnSync(process.execPath, [path.join(__dirname, 'verify-hnair-full.cjs')], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage/);
  assert.equal(result.stdout, '');
});

test('only admits a fresh worktree-local run directory, never an existing DB', () => {
  const dir = fs.mkdtempSync(path.join(root, '.local/hnair-full-unit-'));
  try {
    assert.equal(parseArgs(['--live', '--out', dir]), fs.realpathSync(dir));
    fs.writeFileSync(path.join(dir, 'flight.db'), 'existing');
    assert.throws(() => parseArgs(['--live', '--out', dir]), /Refusing/);
    assert.throws(() => parseArgs(['--live', '--out', '/tmp']), /isolated/);
    assert.throws(() => parseArgs(['--live', '--out', 'relative']), /Usage/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const child = (date, rows) => ({ details: JSON.stringify({ date, originResults: rows }) });
test('reports successful, confirmed-empty, failed and unqueried pairs separately', () => {
  const result = progress(null, [child('2026-12-14', [
    { origin: '北京首都', status: 'success', count: 19, attempts: 1 },
    { origin: '深圳', status: 'empty', count: 0, attempts: 1 },
  ]), child('2026-12-15', [{ origin: '北京首都', status: 'failed', count: 0, attempts: 2, errorCode: 'schedule_query_timeout' }])], ['北京首都', '深圳'], ['2026-12-14', '2026-12-15']);
  assert.deepEqual(result.counts, { expected: 4, success: 1, empty: 1, failed: 1, unqueried: 1, attempts: 4, flights: 19, invalid: 0 });
  assert.equal(result.gaps[0].errorCode, 'schedule_query_timeout');
});

test('adds newly discovered airports to the entire window, without counting them as already queried', () => {
  const parent = { details: JSON.stringify({ executionPlan: { airportList: ['北京首都', '深圳', '保山'] } }), status: 'running' };
  const result = progress(parent, [child('2026-12-14', [{ origin: '北京首都', status: 'empty', count: 0, attempts: 1 }])], ['北京首都', '深圳'], ['2026-12-14', '2026-12-15']);
  assert.equal(result.counts.expected, 6);
  assert.equal(result.counts.unqueried, 5);
  assert.equal(result.parentStatus, 'running');
});

test('detects duplicate/conflicting pair logs instead of silently overwriting evidence', () => {
  const row = { origin: '北京首都', status: 'empty', count: 0, attempts: 1 };
  const result = progress(null, [child('2026-12-14', [row]), child('2026-12-14', [row])], ['北京首都'], ['2026-12-14']);
  assert.equal(result.counts.invalid, 1);
});
