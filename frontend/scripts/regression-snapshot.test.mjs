import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditRows } from './regression-snapshot.mjs';

const stageNames = ['发现机场', '爬取（', '发布 db 和首页快照到 data 分支', '触发 Render 重新构建部署'];
const run = (statuses, status = 'completed') => ({ status, conclusion: statuses.includes('failure') ? 'failure' : 'success',
  steps: statuses.map((conclusion, i) => ({ name: stageNames[i], conclusion, completed_at: '2026-12-01T08:00:10Z' })) });
const commit = '2026-12-01T08:00:09Z';
const source = { total: 16042, crawledAt: '2026-12-01 07:58:22.901' };
const served = { total: 16042, crawledAt: '2026-12-01T07:58:22.901Z' };
const statuses = rows => Object.fromEntries(rows.map(({ name, status }) => [name, status]));

test('proves the current crawler publication and independently compares source and served SQLite metadata', () => {
  const rows = auditRows(run(['success', 'success', 'success', 'success']), commit, source, served);
  assert.deepEqual(statuses(rows), { 'crawler': 'passed', 'data-publish': 'passed', 'render-trigger': 'passed', 'served-snapshot': 'passed' });
});

test('a matching older snapshot does not mask the latest crawler failure', () => {
  const rows = auditRows(run(['failure', 'skipped', 'skipped', 'skipped']), '2026-11-30T18:09:40Z', source, served);
  assert.deepEqual(statuses(rows), { 'crawler': 'failed', 'data-publish': 'not_run', 'render-trigger': 'not_run', 'served-snapshot': 'passed' });
  assert.match(rows[0].evidence, /发现机场/);
});

test('missing stages and old data cannot be reported as a successful new publication', () => {
  assert.equal(statuses(auditRows(run(['success', 'success']), commit, source, served))['data-publish'], 'failed');
  assert.equal(statuses(auditRows(run(['success', 'success', 'success', 'success']), '2026-11-30T18:09:40Z', source, served))['data-publish'], 'failed');
  assert.equal(statuses(auditRows(run(['success', 'success', 'success', 'skipped']), commit, source, served))['render-trigger'], 'not_run');
  assert.equal(statuses(auditRows(run(['success', 'success', 'success', 'success'], 'in_progress'), commit, source, served))['crawler'], 'not_run');
});

test('a successful Render trigger does not prove it loaded the published snapshot', () => {
  for (const mismatch of [{ ...served, total: 16041 }, { ...served, crawledAt: '2026-12-01T07:58:22.900Z' }, { ...served, crawledAt: null }]) {
    assert.equal(statuses(auditRows(run(['success', 'success', 'success', 'success']), commit, source, mismatch))['served-snapshot'], 'failed');
  }
});
