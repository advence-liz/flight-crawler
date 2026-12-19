const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, copyFileSync, readFileSync, rmSync, writeFileSync, existsSync } = require('node:fs');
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
async function patchDetails(db, id, edit) {
  const row = await new Promise((res, rej) => db.get('SELECT details FROM crawler_logs WHERE id=?', [id], (e, r) => e ? rej(e) : res(r)));
  const value = JSON.parse(row.details); edit(value);
  await run(db, 'UPDATE crawler_logs SET details=? WHERE id=?', [JSON.stringify(value), id]);
}
async function recoveryFixture(t, mutate) {
  const f = await fixture(t, async db => {
    await setParent(db, d => {
      d.coverageComplete = false;
      Object.assign(d.coverageReport, { success: 1, failed: 1, invalid: 0, complete: false,
        incompleteSample: [{ origin: 'Alpha', date: dates[0], status: 'failed' }] });
    });
    await run(db, "UPDATE crawler_logs SET status='failed' WHERE id IN (1,2)");
    await setChild(db, d => { d.originResults[0] = { origin: 'Alpha', status: 'failed', count: 0, attempts: 2 }; });
    const repaired = { ...details(), recoverySource: { parentId: 1, githubRunId: '49098406387' } };
    await run(db, 'INSERT INTO crawler_logs VALUES (20,NULL,?,?,?, ?,?)', ['refresh_flights', 'success', JSON.stringify(repaired), iso(-8000), iso(-1000)]);
    await run(db, 'INSERT INTO crawler_logs VALUES (21,20,?,?,?, ?,?)', ['refresh_flights_daily', 'success', JSON.stringify({ date: dates[0], airports: ['Alpha'],
      originResults: [{ origin: 'Alpha', status: 'success', count: 1, attempts: 1 }] }), iso(-7000), iso(-2000)]);
    await run(db, 'UPDATE flights SET crawledAt=? WHERE origin=? AND departureTime=?', [iso(-3000), 'Alpha', `${dates[0]} 12:00:00`]);
    if (mutate) await mutate(db);
  });
  return { ...f, recoveryRunStart: iso(-9000) };
}
function recoveryAudit(f) {
  return spawnSync(process.execPath, [script, f.file, '20', '--run-start', f.recoveryRunStart, '--closed'], {
    encoding: 'utf8', timeout: 15000, env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: join(f.dir, 'summary') },
  });
}
test('recovery independently merges immutable donor evidence with only repaired failed pairs', async t => {
  const f = await recoveryFixture(t), before = digest(f.file);
  const result = recoveryAudit(f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /expected=4.*success=2.*empty=2.*failed=0.*unqueried=0/);
  assert.equal(digest(f.file), before);
});
const invalidRecovery = {
  'missing donor': db => patchDetails(db, 20, d => { d.recoverySource.parentId = 999; }),
  'invalid source run id': db => patchDetails(db, 20, d => { d.recoverySource.githubRunId = 'not-a-run'; }),
  'donor is not a failed root': db => run(db, "UPDATE crawler_logs SET status='success' WHERE id=1"),
  'chained recovery': db => patchDetails(db, 1, d => { d.recoverySource = { parentId: 999, githubRunId: '123' }; }),
  'donor report mismatch': db => patchDetails(db, 1, d => { d.coverageReport.failed = 0; }),
  'missing donor child': db => run(db, 'DELETE FROM crawler_logs WHERE id=2'),
  'duplicate donor outcome': db => patchDetails(db, 2, d => { d.originResults.push(d.originResults[0]); }),
  'missing repair': db => run(db, 'DELETE FROM crawler_logs WHERE id=21'),
  'repair overwrites confirmed pair': db => patchDetails(db, 21, d => { d.airports = ['Beta']; d.originResults = [{ origin: 'Beta', status: 'empty', count: 0, attempts: 1 }]; }),
  'reused row predates donor': db => run(db, 'UPDATE flights SET crawledAt=? WHERE departureTime=?', [iso(-90000), `${dates[1]} 12:00:00`]),
  'repaired row predates repair': db => run(db, 'UPDATE flights SET crawledAt=? WHERE departureTime=?', [iso(-30000), `${dates[0]} 12:00:00`]),
  'donor overlaps repair': db => run(db, 'UPDATE crawler_logs SET endTime=? WHERE id=1', [iso(-1000)]),
  'stale donor': db => run(db, 'UPDATE crawler_logs SET startTime=? WHERE id=1', [iso(-90000000)]),
};
for (const [name, mutate] of Object.entries(invalidRecovery)) test(`recovery rejects ${name}`, async t => {
  const f = await recoveryFixture(t, mutate), before = digest(f.file);
  assert.equal(recoveryAudit(f).status, 1, name);
  assert.equal(digest(f.file), before);
});

test('recovery CLI never skips a newer failed recovery to retry an older donor', async () => {
  const { selectDonor } = require('./recover-crawl-coverage.cjs');
  const latest = { id: 20, details: JSON.stringify({ recoverySource: { parentId: 1 } }) }, original = { id: 1, details: '{}' };
  const chain = { where() { return this; }, andWhere() { return this; }, orderBy() { return this; }, take() { return this; }, async getMany() { return [latest, original]; } };
  assert.equal(await selectDonor({ createQueryBuilder: () => chain }), latest);
  assert.equal(await selectDonor({ findOneBy: async ({ id }) => id === 1 ? original : null }, 1), original);
  assert.equal(await selectDonor({ findOneBy: async () => null }, 999), null);
});
test('workflow restores committed WAL into an isolated closed copy, never ignores it', async t => {
  const f = await fixture(t), workspace = mkdtempSync(join(tmpdir(), 'crawl-restore-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const backend = join(workspace, 'backend'), evidence = join(workspace, '.recovery-evidence');
  mkdirSync(join(backend, 'scripts'), { recursive: true }); mkdirSync(evidence);
  copyFileSync(script, join(backend, 'scripts/check-crawl-coverage.cjs'));
  copyFileSync(join(__dirname, 'close-crawl-snapshot.cjs'), join(backend, 'scripts/close-crawl-snapshot.cjs'));
  const writer = new sqlite.Database(f.file);
  try {
    await run(writer, 'PRAGMA journal_mode=WAL');
    await run(writer, 'INSERT INTO flights VALUES (?,?,?)', ['Beta', `${dates[0]} 13:00:00`, iso(-3000)]);
    copyFileSync(f.file, join(evidence, 'flight-crawler.db'));
    copyFileSync(f.file + '-wal', join(evidence, 'flight-crawler.db-wal'));
    const walHash = digest(join(evidence, 'flight-crawler.db-wal'));
    const workflow = require('js-yaml').load(readFileSync(join(root, '.github/workflows/daily-crawl.yml'), 'utf8'));
    const restore = workflow.jobs['crawl-and-publish'].steps.find(s => s.run?.includes('--seed'));
    const result = spawnSync('/bin/bash', ['-e', '-c', restore.run], { cwd: backend, encoding: 'utf8', timeout: 15000,
      env: { PATH: process.env.PATH, NODE_PATH: join(root, 'backend/node_modules'), RECOVERY_RUN: '123', GITHUB_WORKSPACE: workspace } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const target = join(backend, 'data/flight-crawler.db'), db = new sqlite.Database(target, sqlite.OPEN_READONLY);
    try {
      const row = await new Promise((res, rej) => db.get('SELECT COUNT(*) total FROM flights', (e, r) => e ? rej(e) : res(r)));
      assert.equal(row.total, 3, 'The committed row exists only in the donor WAL');
    } finally { await close(db); }
    for (const suffix of ['-wal', '-shm', '-journal']) assert(!existsSync(target + suffix));
    assert.equal(digest(join(evidence, 'flight-crawler.db-wal')), walHash, 'Downloaded original evidence must be unchanged');
  } finally { await close(writer); }
});
test('snapshot close requires explicit stopped-writer authorization and never creates a missing database', async t => {
  const f = await fixture(t);
  const before = digest(f.file), closer = join(__dirname, 'close-crawl-snapshot.cjs');
  assert.equal(spawnSync(process.execPath, [closer, f.file], { encoding: 'utf8' }).status, 1);
  assert.equal(digest(f.file), before);
  const missing = join(f.dir, 'missing.db');
  assert.equal(spawnSync(process.execPath, [closer, missing, '--writer-stopped'], { encoding: 'utf8' }).status, 1);
  assert(!existsSync(missing));
});
test('Render deployment requests read credentials from environment rather than command arguments', () => {
  const workflow = require('js-yaml').load(readFileSync(join(root, '.github/workflows/daily-crawl.yml'), 'utf8'));
  const steps = workflow.jobs['crawl-and-publish'].steps.filter(s => s.run?.includes('api.render.com'));
  assert.equal(steps.length, 2);
  for (const step of steps) {
    assert(!step.run.includes('-H "Authorization:'), 'Do not expand platform credentials into curl arguments');
    assert(step.run.includes('process.env.RENDER_API_KEY'));
    const script = step.run.split("node <<'JS'\n")[1]?.split('\nJS')[0];
    assert(script, 'Execute the actual workflow JavaScript');
    const fixture = `global.fetch = async (url, options) => {
      const assert = require('node:assert/strict');
      assert(url.startsWith('https://api.render.com/v1/services/'));
      assert.equal(options.method, 'POST'); assert.equal(options.headers.Authorization, 'Bearer fixture');
      assert.deepEqual(JSON.parse(options.body), { clearCache: 'do_not_clear' });
      assert(options.signal instanceof AbortSignal);
      return { ok: true, json: async () => ({ id: 'fixture-deploy' }) };
    };\n`;
    const result = spawnSync(process.execPath, ['-e', fixture + script], {
      encoding: 'utf8', timeout: 10000, env: { ...process.env, RENDER_API_KEY: 'fixture' },
    });
    assert.equal(result.status, 0, result.stderr); assert(result.stdout.includes('fixture-deploy'));
  }
});
test('workflow restores recovery evidence and allows only one bounded failed-pair phase', () => {
  const workflow = require('js-yaml').load(readFileSync(join(root, '.github/workflows/daily-crawl.yml'), 'utf8'));
  assert.equal(workflow.on.workflow_dispatch.inputs.recovery_run.type, 'string');
  assert.equal(workflow.permissions.actions, 'read');
  const steps = workflow.jobs['crawl-and-publish'].steps;
  const download = steps.findIndex(s => s.run?.includes('gh run download'));
  const seed = steps.findIndex(s => s.run?.includes('--seed'));
  assert(download >= 0 && download < seed);
  assert(steps[download].run.includes('actions/runs/'));
  assert(steps[download].run.includes('workflow') || steps[download].run.includes('daily-crawl.yml'));
  assert(steps[seed].run.includes('flight-crawler.db-wal'));
  assert(steps[seed].run.includes('close-crawl-snapshot.cjs'));
  assert(readFileSync(join(__dirname, 'close-crawl-snapshot.cjs'), 'utf8').includes('wal_checkpoint'));
  const startup = steps.find(s => s.name === '启动后端');
  assert(startup.if.includes('recovery_run'));
  const refresh = steps.find(s => s.run?.includes('/initialize/refresh'));
  assert(refresh.run.includes('recover-crawl-coverage.cjs'));
  assert(refresh.run.includes('--source-parent "$TASK_ID"'));
  assert(refresh.run.includes('--output-name recovery_task_id'));
  const publish = steps.find(s => s.run?.includes('git push'));
  assert(publish.env.TASK_ID.includes('recovery_task_id'));
  assert(publish.env.RUN_START.includes('recovery_run_start'));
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

async function legacyRecoveryFixture(t, mutate) {
  const f = await fixture(t, async db => {
    const legacyTaskResults = [
      { taskId: 1, date: dates[0], success: false, count: 0 },
      { taskId: 2, date: dates[1], success: true, count: 1, originResults: child(dates[1]).originResults },
    ];
    const legacyReport = {
      version: 1, expected: 4, success: 1, empty: 1, failed: 0, unqueried: 2, invalid: 0, complete: false,
      incompleteSample: [
        { origin: 'Alpha', date: dates[0], status: 'unqueried' },
        { origin: 'Beta', date: dates[0], status: 'unqueried' },
      ],
    };
    const donor = {
      executionPlan: plan, taskResults: legacyTaskResults, coverageComplete: false, coverageReport: legacyReport,
    };
    await run(db, 'UPDATE crawler_logs SET status=?, details=? WHERE id=1', ['failed', JSON.stringify(donor)]);
    await run(db, 'UPDATE crawler_logs SET status=? WHERE id=2', ['failed']);
    await setChild(db, d => { d.originResults[0] = { origin: 'Alpha', status: 'failed', count: 0, attempts: 1 }; });
    const repaired = { ...details(), recoverySource: { parentId: 1, githubRunId: '50287637021' } };
    await run(db, 'INSERT INTO crawler_logs VALUES (20,NULL,?,?,?, ?,?)', ['refresh_flights', 'success', JSON.stringify(repaired), iso(-8000), iso(-1000)]);
    await run(db, 'INSERT INTO crawler_logs VALUES (21,20,?,?,?, ?,?)', ['refresh_flights_daily', 'success', JSON.stringify({ date: dates[0], airports: ['Alpha'],
      originResults: [{ origin: 'Alpha', status: 'success', count: 1, attempts: 1 }] }), iso(-7000), iso(-2000)]);
    await run(db, 'UPDATE flights SET crawledAt=? WHERE origin=? AND departureTime=?', [iso(-3000), 'Alpha', `${dates[0]} 12:00:00`]);
    if (mutate) await mutate(db);
  });
  return { ...f, recoveryRunStart: iso(-9000) };
}
function legacyAudit(f) {
  return spawnSync(process.execPath, [script, f.file, '20', '--run-start', f.recoveryRunStart, '--closed'], {
    encoding: 'utf8', timeout: 15000, env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: join(f.dir, 'summary') },
  });
}
test('recovery accepts a legacy 12-18 donor whose stored report collapsed a task-exception day but children are complete', async t => {
  const f = await legacyRecoveryFixture(t), before = digest(f.file);
  const result = legacyAudit(f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /expected=4.*success=2.*empty=2.*failed=0.*unqueried=0/);
  assert.equal(digest(f.file), before);
});
const invalidLegacy = {
  'legacy report tampered': db => patchDetails(db, 1, d => { d.coverageReport.success = 2; }),
  'legacy report unqueried wrong': db => patchDetails(db, 1, d => { d.coverageReport.unqueried = 1; }),
  'legacy report hides failure count': db => patchDetails(db, 1, d => { d.coverageReport.failed = 1; }),
  'legacy report sample tampered': db => patchDetails(db, 1, d => { d.coverageReport.incompleteSample = []; }),
};
for (const [name, mutate] of Object.entries(invalidLegacy)) test(`recovery rejects legacy donor: ${name}`, async t => {
  const f = await legacyRecoveryFixture(t, mutate), before = digest(f.file);
  assert.equal(legacyAudit(f).status, 1, name);
  assert.equal(digest(f.file), before);
});
test('recovery accepts legacy donor evidence reconstructed from complete children without taskResults', async t => {
  const f = await legacyRecoveryFixture(t, db => patchDetails(db, 1, d => { delete d.taskResults; }));
  const result = legacyAudit(f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
test('recovery CLI failure formatter prints a sanitized truncated reason and step summary', t => {
  const dir = mkdtempSync(join(tmpdir(), 'crawl-recovery-error-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const formatter = join(__dirname, 'format-recovery-error.cjs');
  const result = spawnSync(process.execPath, [formatter], {
    encoding: 'utf8', timeout: 10000,
    input: JSON.stringify({ success: false, error: `https://private.example.invalid/a?token=abc Cookie=session-secret Authorization: Bearer xyz ${'x'.repeat(600)}` }),
    env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: join(dir, 'summary') },
  });
  assert.equal(result.status, 0, result.stderr);
  const output = result.stdout + result.stderr;
  assert.match(output, /Crawl recovery|恢复 CLI/);
  assert(!output.includes('private.example.invalid'));
  assert(!output.includes('session-secret'));
  assert(!output.includes('Bearer xyz'));
  assert(output.length < 700);
  const summary = readFileSync(join(dir, 'summary'), 'utf8');
  assert.match(summary, /Crawl recovery|恢复 CLI/);
  assert(!summary.includes('private.example.invalid'));
});
test('workflow reports sanitized recovery CLI failures and never silently exits on taskId parse failure', () => {
  const workflow = require('js-yaml').load(readFileSync(join(root, '.github/workflows/daily-crawl.yml'), 'utf8'));
  const refresh = workflow.jobs['crawl-and-publish'].steps.find(s => s.run?.includes('/initialize/refresh'));
  assert(refresh.run.includes('format-recovery-error.cjs'));
  assert(refresh.run.includes('run_recovery_cli') || refresh.run.includes('恢复 CLI 失败'));
  assert(refresh.run.includes('恢复 CLI 执行失败'));
  assert(refresh.run.includes('不发布'));
});
