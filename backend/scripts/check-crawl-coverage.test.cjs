const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const sqlite = require('sqlite3');
const script = resolve(__dirname, 'check-crawl-coverage.cjs');
const root = resolve(__dirname, '../..');
const run = (db, sql, params = []) => new Promise((res, rej) => db.run(sql, params, e => e ? rej(e) : res()));
const close = db => new Promise((res, rej) => db.close(e => e ? rej(e) : res()));
const iso = delta => new Date(Date.now() + delta).toISOString();
const dates = [1, 2].map(n => new Date(Date.now() + 8 * 3600000 + n * 86400000).toISOString().slice(0, 10));
const plan = { airportList: ['Alpha', 'Beta'], dateRange: dates };
const details = () => ({ executionPlan: plan, coverageComplete: true, coverageReport: {
  version: 1, expected: 4, success: 2, empty: 2, failed: 0, unqueried: 0, complete: true,
} });
const child = date => ({ date, airports: ['Alpha', 'Beta'], originResults: [
  { origin: 'Alpha', status: 'success', count: 3, attempts: 1 },
  { origin: 'Beta', status: 'empty', count: 0, attempts: 2 },
] });
async function fixture(t, mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'crawl-coverage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'snapshot.db');
  const db = await new Promise((res, rej) => { const d = new sqlite.Database(file, e => e ? rej(e) : res(d)); });
  await run(db, 'CREATE TABLE airports (name TEXT, enableCrawl INTEGER)');
  await run(db, 'CREATE TABLE crawler_logs (id INTEGER PRIMARY KEY, parentId INTEGER, taskType TEXT, status TEXT, details TEXT, startTime TEXT, endTime TEXT)');
  await run(db, 'CREATE TABLE flights (origin TEXT, departureTime TEXT, crawledAt TEXT)');
  await run(db, "INSERT INTO airports VALUES ('Alpha',1),('Beta',1),('Disabled',0)");
  const started = iso(-50000), ended = iso(-10000), runStart = iso(-60000);
  await run(db, 'INSERT INTO crawler_logs VALUES (1,NULL,?,?,?, ?,?)', ['refresh_flights', 'success', JSON.stringify(details()), started, ended]);
  for (const [i, date] of dates.entries()) {
    await run(db, 'INSERT INTO crawler_logs VALUES (?,1,?,?,?, ?,?)', [i + 2, 'refresh_flights_daily', 'success', JSON.stringify(child(date)), iso(-40000), iso(-20000)]);
    await run(db, 'INSERT INTO flights VALUES (?,?,?)', ['Alpha', `${date} 12:00:00`, iso(-30000)]);
  }
  if (mutate) await mutate(db, dir);
  await close(db);
  return { file, dir, runStart };
}
function audit(f, extra = []) {
  return spawnSync(process.execPath, [script, f.file, '1', '--run-start', f.runStart, ...extra], {
    encoding: 'utf8', timeout: 15000, env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: join(f.dir, 'summary') },
  });
}
function digest(file) { return createHash('sha256').update(readFileSync(file)).digest('hex'); }
async function setParent(db, edit) { const d = details(); edit(d); await run(db, 'UPDATE crawler_logs SET details=? WHERE id=1', [JSON.stringify(d)]); }
async function setChild(db, edit) { const d = child(dates[0]); edit(d); await run(db, 'UPDATE crawler_logs SET details=? WHERE id=2', [JSON.stringify(d)]); }

test('complete coverage passes with deduplicated flight counts, produces summary, never mutates source', async t => {
  const f = await fixture(t); const before = digest(f.file); const result = audit(f, ['--closed']);
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /expected=4.*success=2.*empty=2/);
  assert.match(readFileSync(join(f.dir, 'summary'), 'utf8'), /PASS/);
  assert.equal(digest(f.file), before); assert(existsSync(f.file));
});
test('fully proven empty coverage can publish without a flight-count heuristic', async t => {
  const f = await fixture(t, async db => {
    await setParent(db, d => { d.coverageReport.success = 0; d.coverageReport.empty = 4; });
    for (const [i, date] of dates.entries()) {
      const d = child(date); d.originResults[0] = { origin: 'Alpha', status: 'empty', count: 0, attempts: 1 };
      await run(db, 'UPDATE crawler_logs SET details=? WHERE id=?', [JSON.stringify(d), i + 2]);
    }
    await run(db, 'DELETE FROM flights');
  });
  assert.equal(audit(f, ['--closed', '--future-only']).status, 0);
});
const invalid = {
  'missing pair': db => setChild(db, d => d.originResults.pop()),
  'duplicate pair': db => setChild(db, d => d.originResults.push(d.originResults[0])),
  'conflicting pair': db => setChild(db, d => d.originResults.push({ ...d.originResults[0], status: 'empty', count: 0 })),
  'failed origin': db => setChild(db, d => { d.originResults[0].status = 'failed'; }),
  'unqueried origin': db => setChild(db, d => { d.originResults[0].status = 'unqueried'; }),
  'unknown origin status': db => setChild(db, d => { d.originResults[0].status = 'ok'; }),
  'zero success': db => setChild(db, d => { d.originResults[0].count = 0; }),
  'nonzero empty': db => setChild(db, d => { d.originResults[1].count = 1; }),
  'invalid attempts': db => setChild(db, d => { d.originResults[0].attempts = 3; }),
  'unknown airport': db => setChild(db, d => { d.originResults[0].origin = 'Unknown'; }),
  'airport declaration mismatch': db => setChild(db, d => { d.airports = ['Alpha']; }),
  'conflicting date fields': db => setChild(db, d => { d.dateRange = [dates[1]]; }),
  'multiple child dates': db => setChild(db, d => { delete d.date; d.dateRange = dates; }),
  'plan omits enabled airport': db => setParent(db, d => { d.executionPlan = { ...plan, airportList: ['Alpha'] }; }),
  'plan duplicates date': db => setParent(db, d => { d.executionPlan = { ...plan, dateRange: [dates[0], dates[0]] }; }),
  'invalid calendar date': db => setParent(db, d => { d.executionPlan = { ...plan, dateRange: ['2026-02-30'] }; }),
  'inconsistent report': db => setParent(db, d => { d.coverageReport.success = 4; }),
  'missing report': db => setParent(db, d => { delete d.coverageReport; }),
  'incomplete parent': db => setParent(db, d => { d.coverageComplete = false; }),
  'string complete flag': db => setParent(db, d => { d.coverageReport.complete = 'true'; }),
  'pending child': db => run(db, "UPDATE crawler_logs SET status='pending' WHERE id=2"),
  'failed parent': db => run(db, "UPDATE crawler_logs SET status='failed' WHERE id=1"),
  'wrong parent provenance': db => run(db, 'UPDATE crawler_logs SET parentId=999 WHERE id=2'),
  'old run': db => run(db, 'UPDATE crawler_logs SET startTime=? WHERE id=1', [iso(-120000)]),
  'stale snapshot': db => run(db, 'UPDATE crawler_logs SET startTime=?,endTime=? WHERE id=1', [iso(-90000000), iso(-89000000)]),
  'future parent': db => run(db, 'UPDATE crawler_logs SET endTime=? WHERE id=1', [iso(3600000)]),
  'child predates parent': db => run(db, 'UPDATE crawler_logs SET startTime=? WHERE id=2', [iso(-120000)]),
  'missing fresh rows': db => run(db, 'DELETE FROM flights'),
  'stale flight row': db => run(db, 'UPDATE flights SET crawledAt=?', [iso(-120000)]),
  'invalid flight timestamp': db => run(db, "UPDATE flights SET crawledAt='broken'"),
  'empty still has rows': db => run(db, 'INSERT INTO flights VALUES (?,?,?)', ['Beta', `${dates[0]} 12:00:00`, iso(-30000)]),
  'malformed parent JSON': db => run(db, "UPDATE crawler_logs SET details='{' WHERE id=1"),
  'malformed child JSON': db => run(db, "UPDATE crawler_logs SET details='null' WHERE id=2"),
};
for (const [name, mutate] of Object.entries(invalid)) test(`rejects ${name}`, async t => {
  const f = await fixture(t, mutate); const before = digest(f.file); const result = audit(f);
  assert.equal(result.status, 1, `${name}: ${result.stdout} ${result.stderr}`);
  assert.match(readFileSync(join(f.dir, 'summary'), 'utf8'), /FAIL/); assert.equal(digest(f.file), before);
});
test('compensation children cover only new origins; dateRange singleton accepted', async t => {
  const f = await fixture(t, async db => {
    for (const [i, date] of dates.entries()) {
      const d = child(date); d.airports = ['Alpha']; d.originResults.pop(); delete d.date; d.dateRange = [date];
      await run(db, 'UPDATE crawler_logs SET details=? WHERE id=?', [JSON.stringify(d), i + 2]);
      await run(db, 'INSERT INTO crawler_logs VALUES (?,1,?,?,?, ?,?)', [i + 4, 'refresh_flights_daily', 'success', JSON.stringify({ date, airports: ['Beta'], originResults: [child(date).originResults[1]] }), iso(-35000), iso(-20000)]);
    }
  });
  assert.equal(audit(f).status, 0);
});
test('final audit still checks future evidence and exact provenance', async t => {
  const f = await fixture(t); assert.equal(audit(f, ['--closed', '--future-only']).status, 0);
  const result = audit({ ...f, runStart: iso(0) }, ['--closed', '--future-only']); assert.equal(result.status, 1);
});
test('Beijing midnight rollover permits expiry cleanup only for no-longer-future pairs', async t => {
  const runStartMs = Date.parse(`${dates[0]}T00:00:00Z`) - 8 * 3600000 - 60000;
  const at = n => new Date(runStartMs + n).toISOString();
  const f = await fixture(t, async db => {
    await run(db, 'UPDATE crawler_logs SET startTime=?,endTime=? WHERE id=1', [at(10000), at(50000)]);
    await run(db, 'UPDATE crawler_logs SET startTime=?,endTime=? WHERE parentId=1', [at(20000), at(40000)]);
    await run(db, 'UPDATE flights SET crawledAt=?', [at(30000)]);
    await run(db, 'DELETE FROM flights WHERE substr(departureTime,1,10)=?', [dates[0]]);
  });
  const now = runStartMs + 9 * 3600000;
  const invoke = extra => {
    const argv = [process.execPath, script, f.file, '1', '--run-start', at(0), ...extra];
    return spawnSync(process.execPath, ['-e', `Date.now=()=>${now}; process.argv=${JSON.stringify(argv)}; require(${JSON.stringify(script)});`], { encoding: 'utf8' });
  };
  assert.equal(invoke(['--closed', '--future-only']).status, 0, 'expired first date is allowed to be cleaned');
  assert.equal(invoke(['--closed']).status, 1, 'complete immediate audit still requires first-date flight evidence');
  const db = new sqlite.Database(f.file);
  await run(db, 'DELETE FROM flights'); await close(db);
  assert.equal(invoke(['--closed', '--future-only']).status, 1, 'future evidence cannot be removed by cleanup');
});
test('no summary environment is needed, but run-start is mandatory', async t => {
  const f = await fixture(t);
  const invoke = args => spawnSync(process.execPath, [script, f.file, '1', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(invoke(['--run-start', f.runStart]).status, 0);
  assert.equal(invoke([]).status, 1);
});
test('rejects a missing calendar day independently of reported totals', async t => {
  const f = await fixture(t, db => setParent(db, d => { d.executionPlan = { ...plan, dateRange: [dates[0], new Date(Date.parse(dates[1]) + 86400000).toISOString().slice(0, 10)] }; }));
  assert.equal(audit(f).status, 1);
});
test('seed requires enabled airports and rejects duplicate airport names', async t => {
  for (const sql of ['UPDATE airports SET enableCrawl=0', "INSERT INTO airports VALUES ('Alpha',1)"]) {
    const f = await fixture(t, db => run(db, sql));
    assert.equal(spawnSync(process.execPath, [script, f.file, '--seed'], { encoding: 'utf8' }).status, 1);
  }
});
test('closed seed validates integrity and rejects all sidecars', async t => {
  const f = await fixture(t);
  const invoke = () => spawnSync(process.execPath, [script, f.file, '--seed'], { encoding: 'utf8' });
  assert.equal(invoke().status, 0);
  for (const ext of ['-wal', '-shm', '-journal']) {
    writeFileSync(f.file + ext, 'sidecar'); assert.equal(invoke().status, 1); rmSync(f.file + ext);
  }
  writeFileSync(f.file, 'not a SQLite database'); assert.equal(invoke().status, 1);
});
test('missing database is rejected, never created', async t => {
  const f = await fixture(t); rmSync(f.file); assert.equal(audit(f).status, 1); assert(!existsSync(f.file));
});
test('live WAL reads committed evidence (no immutable bypass)', async t => {
  const f = await fixture(t);
  const db = new sqlite.Database(f.file); await run(db, 'PRAGMA journal_mode=WAL');
  await run(db, 'DELETE FROM flights');
  try { assert.equal(audit(f).status, 1, 'must observe committed WAL deletion'); } finally { await close(db); }
});
for (const status of ['running', 'success', 'failed']) {
  test(`workflow reads a 600KB ${status} progress response without command-line argument limits`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'crawl-progress-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'response.json');
    writeFileSync(file, JSON.stringify({ status, details: { taskResults: 'x'.repeat(600000) } }));
    const workflow = require('js-yaml').load(readFileSync(join(root, '.github/workflows/daily-crawl.yml'), 'utf8'));
    const refresh = workflow.jobs['crawl-and-publish'].steps.find(s => s.run?.includes('/initialize/refresh'));
    const statement = refresh.run.split('\n').find(line => line.trimStart().startsWith('STATUS='));
    assert(statement, 'Execute the actual workflow parser, not a substitute');
    assert(!statement.includes('process.argv'), 'Linux rejects a single JSON argument above 128KB even when macOS accepts it');
    const result = spawnSync('/bin/bash', ['-e', '-c', `LOG=$(cat "$1")\n${statement}\nprintf '%s' "$STATUS"`, 'test', file],
      { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, status);
  });
}
test('workflow reads a large task creation response without repeating the POST', t => {
  const dir = mkdtempSync(join(tmpdir(), 'crawl-progress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'response.json');
  writeFileSync(file, JSON.stringify({ taskId: 859, details: 'x'.repeat(600000) }));
  const workflow = require('js-yaml').load(readFileSync(join(root, '.github/workflows/daily-crawl.yml'), 'utf8'));
  const refresh = workflow.jobs['crawl-and-publish'].steps.find(s => s.run?.includes('/initialize/refresh'));
  const statement = refresh.run.split('\n').find(line => line.trimStart().startsWith('TASK_ID='));
  assert(!statement.includes('process.argv'), 'Task creation JSON must also use stdin on Linux');
  const result = spawnSync('/bin/bash', ['-e', '-c', `RESP=$(cat "$1")\n${statement}\nprintf '%s' "$TASK_ID"`, 'test', file],
    { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '859');
});
test('workflow retains failed-run SQLite evidence only after stopping its writer', () => {
  const workflow = require('js-yaml').load(readFileSync(join(root, '.github/workflows/daily-crawl.yml'), 'utf8'));
  const steps = workflow.jobs['crawl-and-publish'].steps;
  const stop = steps.findIndex(s => s.name === '停止后端');
  const evidence = steps.findIndex(s => s.uses === 'actions/upload-artifact@v4');
  assert(evidence > stop);
  assert(steps[evidence].if.includes('failure()'));
  assert(steps[evidence].if.includes('steps.stop.outcome'));
  assert(steps[evidence].with.path.includes('flight-crawler.db'));
  assert(steps[evidence].with.path.includes('flight-crawler.db-wal'));
  assert(steps[evidence].with.path.includes('flight-crawler.db-shm'));
  assert(!steps[evidence].with.path.includes('server.log'));
});
test('workflow restores persisted seed before startup and gates twice without whole-refresh retries or debug publication', () => {
  const workflow = require('js-yaml').load(readFileSync(join(root, '.github/workflows/daily-crawl.yml'), 'utf8'));
  assert.equal(workflow.concurrency.group, 'daily-crawl'); assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.equal(workflow.jobs['crawl-and-publish'].env.TZ, 'UTC', 'Flight wall-clock storage must not depend on runner timezone');
  const steps = workflow.jobs['crawl-and-publish'].steps;
  const seed = steps.findIndex(s => s.run?.includes('--seed'));
  const startup = steps.findIndex(s => s.run?.includes('nohup node'));
  assert(seed >= 0 && seed < startup);
  assert(!steps.some(s => s.run?.includes('/initialize/discover')), 'Persisted seed + dynamic refresh discovery must not be blocked by a redundant seed-discovery crawl');
  const refresh = steps.find(s => s.run?.includes('/initialize/refresh'));
  assert(!refresh.run.includes('for attempt')); assert(refresh.run.includes('GITHUB_OUTPUT'));
  assert(refresh.run.includes('check-crawl-coverage.cjs'));
  const publish = steps.find(s => s.run?.includes('git push'));
  assert(publish.if.includes("skip_crawl != 'true'"));
  assert(publish.run.includes('--future-only')); assert(publish.run.includes('--closed'));
  assert(!publish.run.includes('x-access-token:')); assert(!publish.run.includes('git clone'));
  assert(publish.run.indexOf('check-crawl-coverage.cjs') < publish.run.indexOf('cp '));
  assert(steps.some(s => s.uses === 'actions/checkout@v4' && s.with?.ref === 'data'));
  assert(steps.some(s => s.if?.includes('failure()') && s.run?.includes('GITHUB_STEP_SUMMARY')));
});
