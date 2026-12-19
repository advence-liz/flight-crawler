import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { auditRows, snapshotFreshnessRow } from './regression-snapshot.mjs';

const crawl = '爬取并立即独立审计（仅 origin 内部两次尝试，不重跑整轮）';
const publish = '最终覆盖门禁并发布 db 和首页快照到 data 分支';
const render = '触发 Render 重新构建部署';
const stageNames = [crawl, publish, render];
const run = (statuses, status = 'completed') => ({ status, conclusion: statuses.includes('failure') ? 'failure' : 'success',
  steps: statuses.map((conclusion, i) => ({
    name: stageNames[i], conclusion, started_at: '2026-12-01T08:00:09Z', completed_at: '2026-12-01T08:00:10Z',
  })) });
const commit = '2026-12-01T08:00:09Z';
const source = { total: 16042, crawledAt: '2026-12-01 07:58:22.901' };
const served = { total: 16042, crawledAt: '2026-12-01T07:58:22.901Z' };
const statuses = rows => Object.fromEntries(rows.map(({ name, status }) => [name, status]));

test('audit stages match the current daily crawl workflow', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/daily-crawl.yml', import.meta.url), 'utf8');
  for (const name of stageNames) assert.ok(workflow.includes(`- name: ${name}`), `Missing workflow step: ${name}`);
});

test('proves the current crawler publication and independently compares source and served SQLite metadata', () => {
  const rows = auditRows(run(['success', 'success', 'success']), commit, source, served);
  assert.deepEqual(statuses(rows), { 'crawler': 'passed', 'data-publish': 'passed', 'render-trigger': 'passed', 'served-snapshot': 'passed' });
});

test('a matching older snapshot does not mask the latest crawler failure', () => {
  const rows = auditRows(run(['failure', 'skipped', 'skipped']), '2026-11-30T18:09:40Z', source, served);
  assert.deepEqual(statuses(rows), { 'crawler': 'failed', 'data-publish': 'not_run', 'render-trigger': 'not_run', 'served-snapshot': 'passed' });
  assert.match(rows[0].evidence, /爬取并立即独立审计/);
});

test('missing stages and old data cannot be reported as a successful new publication', () => {
  assert.equal(statuses(auditRows(run(['success']), commit, source, served))['data-publish'], 'failed');
  assert.equal(statuses(auditRows(run(['success', 'success', 'success']), '2026-11-30T18:09:40Z', source, served))['data-publish'], 'failed');
  assert.equal(statuses(auditRows(run(['success', 'success', 'skipped']), commit, source, served))['render-trigger'], 'not_run');
  assert.equal(statuses(auditRows(run(['success', 'success', 'success'], 'in_progress'), commit, source, served))['crawler'], 'not_run');
});

test('a successful Render trigger does not prove it loaded the published snapshot', () => {
  for (const mismatch of [{ ...served, total: 16041 }, { ...served, crawledAt: '2026-12-01T07:58:22.900Z' }, { ...served, crawledAt: null }]) {
    assert.equal(statuses(auditRows(run(['success', 'success', 'success']), commit, source, mismatch))['served-snapshot'], 'failed');
  }
});

test('long-running lack of new data publication fails the read-only freshness audit', () => {
  const now = Date.parse('2026-12-19T08:00:00Z');
  const fresh = snapshotFreshnessRow('2026-12-19T02:00:00Z', { crawledAt: '2026-12-19T01:58:00Z' }, { now, maxAgeHours: 36 });
  assert.equal(fresh.status, 'passed');
  const stale = snapshotFreshnessRow('2026-12-17T02:00:00Z', { crawledAt: '2026-12-17T01:58:00Z' }, { now, maxAgeHours: 36 });
  assert.equal(stale.status, 'failed');
  assert.match(stale.evidence, /limit 36h/);
  assert.equal(snapshotFreshnessRow('bad', { crawledAt: null }, { now, maxAgeHours: 36 }).status, 'failed');
});

test('flight regression schedules a read-only snapshot audit without adding any crawl trigger', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/flight-regression.yml', import.meta.url), 'utf8');
  assert.match(workflow, /schedule:\s*\n\s*#.*\n\s*- cron: '0 3 \* \* \*'/);
  assert.match(workflow, /snapshot-audit:\s*\n\s*if: .*github\.event_name == 'schedule'/);
  assert(!workflow.includes('/initialize/refresh'));
  assert(!workflow.includes('daily-crawl.yml'));
});
