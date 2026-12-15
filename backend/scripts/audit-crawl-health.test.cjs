const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const sqlite = require('sqlite3');
const script = resolve(__dirname, 'audit-crawl-health.cjs');
const run = (db, sql, params = []) => new Promise((res, rej) => db.run(sql, params, e => e ? rej(e) : res()));
const close = db => new Promise((res, rej) => db.close(e => e ? rej(e) : res()));
const nowMs = Date.now();
const iso = delta => new Date(nowMs + delta).toISOString();
const dates = ['2099-01-01', '2099-01-02'];
const plan = {
  strategy: 'json', dateRange: dates, airportList: ['Alpha', 'Beta'], totalDays: 2, totalAirports: 2,
  dateConcurrency: 4, airportConcurrency: 4, maxQueryConcurrency: 4, queryStartIntervalMs: 550,
};
const report = {
  version: 1, expected: 4, success: 3, empty: 1, failed: 0, unqueried: 0, invalid: 0, complete: true, incompleteSample: [],
};
const started = iso(-120000), ended = iso(-20000);

async function schema(db) {
  await run(db, 'CREATE TABLE airports (name TEXT, enableCrawl INTEGER)');
  await run(db, 'CREATE TABLE crawler_logs (id INTEGER PRIMARY KEY, parentId INTEGER, taskType TEXT, status TEXT, details TEXT, startTime TEXT, endTime TEXT)');
  await run(db, `CREATE TABLE flights (id INTEGER PRIMARY KEY AUTOINCREMENT, flightNo TEXT, origin TEXT, destination TEXT,
    departureTime TEXT, arrivalTime TEXT, cardType TEXT, crawledAt TEXT, has666Card INTEGER, has2666Card INTEGER)`);
  await run(db, "INSERT INTO airports VALUES ('Alpha',1),('Beta',1),('Gamma',1)");
}
async function addFlight(db, { flightNo, origin, destination = 'Gamma', departureTime, arrivalTime, cardType, has666Card, has2666Card, crawledAt = iso(-40000) }) {
  await run(db, 'INSERT INTO flights (flightNo,origin,destination,departureTime,arrivalTime,cardType,crawledAt,has666Card,has2666Card) VALUES (?,?,?,?,?,?,?,?,?)',
    [flightNo, origin, destination, departureTime, arrivalTime, cardType, crawledAt, has666Card, has2666Card]);
}
async function baseBuild(db) {
  const details = { executionPlan: plan, coverageComplete: true, coverageReport: report };
  await run(db, 'INSERT INTO crawler_logs VALUES (?,?,?,?,?,?,?)', [1, null, 'refresh_flights', 'success', JSON.stringify(details), started, ended]);
  await run(db, 'INSERT INTO crawler_logs VALUES (?,?,?,?,?,?,?)', [2, 1, 'refresh_flights_daily', 'success', JSON.stringify({
    date: dates[0], airports: ['Alpha', 'Beta'], originResults: [
      { origin: 'Alpha', status: 'success', count: 2, attempts: 2 },
      { origin: 'Beta', status: 'empty', count: 0, attempts: 1 },
    ],
  }), iso(-110000), iso(-70000)]);
  await run(db, 'INSERT INTO crawler_logs VALUES (?,?,?,?,?,?,?)', [3, 1, 'refresh_flights_daily', 'success', JSON.stringify({
    date: dates[1], airports: ['Alpha', 'Beta'], originResults: [
      { origin: 'Alpha', status: 'success', count: 1, attempts: 1 },
      { origin: 'Beta', status: 'success', count: 1, attempts: 1 },
    ],
  }), iso(-100000), iso(-30000)]);
  await addFlight(db, { flightNo: 'HU1001', origin: 'Alpha', destination: 'Beta', departureTime: '2099-01-01 08:00:00.000', arrivalTime: '2099-01-01 10:00:00.000', cardType: '666权益卡航班', has666Card: 1, has2666Card: 0 });
  await addFlight(db, { flightNo: 'HU1002', origin: 'Alpha', destination: 'Gamma', departureTime: '2099-01-01 09:00:00.000', arrivalTime: '2099-01-01 11:00:00.000', cardType: '666权益卡航班,2666权益卡航班', has666Card: 1, has2666Card: 1 });
  await addFlight(db, { flightNo: 'HU1003', origin: 'Alpha', destination: 'Beta', departureTime: '2099-01-02 08:00:00.000', arrivalTime: '2099-01-02 09:00:00.000', cardType: '2666权益卡航班', has666Card: 0, has2666Card: 1 });
  await addFlight(db, { flightNo: 'HU1004', origin: 'Beta', destination: 'Alpha', departureTime: '2099-01-02 10:00:00.000', arrivalTime: '2099-01-02 12:00:00.000', cardType: '666权益卡航班,2666权益卡航班', has666Card: 1, has2666Card: 1 });
}
async function fixture(t, mutate = null, build = baseBuild) {
  const dir = mkdtempSync(join(tmpdir(), 'crawl-health-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'snapshot.db');
  const db = await new Promise((res, rej) => { const handle = new sqlite.Database(file, e => e ? rej(e) : res(handle)); });
  await schema(db);
  await build(db);
  if (mutate) await mutate(db, dir);
  await close(db);
  return { file, dir };
}
function audit(f, args = [], env = {}) {
  return spawnSync(process.execPath, [script, f.file, '1', '--closed', ...args], {
    encoding: 'utf8', timeout: 15000,
    env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: join(f.dir, 'summary'), ...env },
  });
}
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');

test('valid JSON snapshot passes accuracy and stability audit without mutating source', async t => {
  const f = await fixture(t);
  const before = digest(f.file);
  const reportFile = join(f.dir, 'health.json');
  const result = audit(f, ['--expect-strategy', 'json', '--report', reportFile]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /PASS health parent=1 strategy=json expectedStrategy=json expected=4 success=3 empty=1 failed=0 unqueried=0/);
  assert.match(result.stdout, /attempts\(once\/twice\/other\)=3\/1\/0/);
  assert.match(result.stdout, /flights stored=4 reported=4 dates=2099-01-01\.\.2099-01-02 distinctDates=2/);
  assert.match(result.stdout, /accuracy fatal=0 warnings=0/);
  assert.match(readFileSync(join(f.dir, 'summary'), 'utf8'), /PASS health/);
  const saved = JSON.parse(readFileSync(reportFile, 'utf8'));
  assert.equal(saved.passed, true);
  assert.equal(saved.strategy, 'json');
  assert.equal(saved.coverage.expected, 4);
  assert.equal(saved.flights.stored, 4);
  assert.equal(saved.attempts.retried, 1);
  assert.equal(saved.accuracy.issueSamples.length, 0);
  assert.equal(digest(f.file), before);
});

test('recovery snapshot combines donor outcomes and repaired pair counts', async t => {
  const f = await fixture(t, null, async db => {
    await run(db, 'INSERT INTO crawler_logs VALUES (?,?,?,?,?,?,?)', [10, null, 'refresh_flights', 'failed', JSON.stringify({
      executionPlan: plan, coverageComplete: false,
      coverageReport: { ...report, success: 0, empty: 0, failed: 1, unqueried: 1, complete: false },
    }), iso(-300000), ended]);
    await run(db, 'INSERT INTO crawler_logs VALUES (?,?,?,?,?,?,?)', [11, 10, 'refresh_flights_daily', 'success', JSON.stringify({
      date: dates[0], airports: ['Alpha'], originResults: [{ origin: 'Alpha', status: 'success', count: 2, attempts: 1 }],
    }), iso(-110000), iso(-70000)]);
    await run(db, 'INSERT INTO crawler_logs VALUES (?,?,?,?,?,?,?)', [12, 10, 'refresh_flights_daily', 'failed', JSON.stringify({
      date: dates[1], airports: ['Alpha'], originResults: [{ origin: 'Alpha', status: 'failed', count: 0, attempts: 2, errorCode: 'schedule_query_timeout' }],
    }), iso(-100000), iso(-80000)]);
    const recoveryPlan = { ...plan, airportList: ['Alpha'], totalAirports: 1 };
    await run(db, 'INSERT INTO crawler_logs VALUES (?,?,?,?,?,?,?)', [20, null, 'refresh_flights', 'success', JSON.stringify({
      executionPlan: recoveryPlan, coverageComplete: true, recoverySource: { parentId: 10, githubRunId: '12345' },
      coverageReport: { ...report, expected: 2, success: 2, empty: 0 },
    }), started, ended]);
    await run(db, 'INSERT INTO crawler_logs VALUES (?,?,?,?,?,?,?)', [21, 20, 'refresh_flights_daily', 'success', JSON.stringify({
      date: dates[1], airports: ['Alpha'], originResults: [{ origin: 'Alpha', status: 'success', count: 1, attempts: 1 }],
    }), iso(-110000), iso(-30000)]);
    await addFlight(db, { flightNo: 'HU1001', origin: 'Alpha', destination: 'Beta', departureTime: '2099-01-01 08:00:00.000', arrivalTime: '2099-01-01 10:00:00.000', cardType: '666权益卡航班', has666Card: 1, has2666Card: 0 });
    await addFlight(db, { flightNo: 'HU1002', origin: 'Alpha', destination: 'Beta', departureTime: '2099-01-01 09:00:00.000', arrivalTime: '2099-01-01 11:00:00.000', cardType: '666权益卡航班', has666Card: 1, has2666Card: 0 });
    await addFlight(db, { flightNo: 'HU1003', origin: 'Alpha', destination: 'Beta', departureTime: '2099-01-02 08:00:00.000', arrivalTime: '2099-01-02 09:00:00.000', cardType: '666权益卡航班', has666Card: 1, has2666Card: 0 });
  });
  const reportFile = join(f.dir, 'health.json');
  const result = spawnSync(process.execPath, [script, f.file, '20', '--closed', '--expect-strategy', 'json', '--report', reportFile], {
    encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /PASS health parent=20 strategy=json expectedStrategy=json expected=2 success=2 empty=0/);
  assert.match(result.stdout, /duration=100\.0s span=280\.0s/);
  assert.match(result.stdout, /errorCodes=\{"schedule_query_timeout":1\}/);
  assert.match(result.stdout, /recoverySource=10/);
  const saved = JSON.parse(readFileSync(reportFile, 'utf8'));
  assert.equal(saved.recoverySource, 10);
  assert.equal(saved.effectiveDurationMs, 280000);
  assert.equal(saved.flights.stored, 3);
  assert.equal(saved.coverage.success, 2);
});

test('strategy is inferred for legacy plans and mismatches fail', async t => {
  const f = await fixture(t, async db => {
    const row = await new Promise((res, rej) => db.get('SELECT details FROM crawler_logs WHERE id=1', (e, r) => e ? rej(e) : res(r)));
    const details = JSON.parse(row.details);
    delete details.executionPlan.strategy;
    await run(db, 'UPDATE crawler_logs SET details=? WHERE id=1', [JSON.stringify(details)]);
  });
  const inferred = audit(f, ['--expect-strategy', 'json']);
  assert.equal(inferred.status, 0, inferred.stdout);
  assert.match(inferred.stdout, /strategy=json/);
  const mismatch = audit(f, ['--expect-strategy', 'dom']);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stdout, /strategy mismatch: plan reported json, expected dom/);
});

const invalidFlights = {
  'invalid flight number': [db => run(db, "UPDATE flights SET flightNo='bad' WHERE id=1"), 'invalid_flight_no'],
  'invalid timestamp': [db => run(db, "UPDATE flights SET arrivalTime='not-a-time' WHERE id=1"), 'invalid_timestamp'],
  'arrival before departure': [db => run(db, "UPDATE flights SET arrivalTime='2099-01-01 07:00:00.000' WHERE id=1"), 'arrival_before_departure'],
  'card flag mismatch': [db => run(db, 'UPDATE flights SET has2666Card=1 WHERE id=1'), 'card_flag_mismatch'],
  'invalid card token': [db => run(db, "UPDATE flights SET cardType='666权益卡航班,666权益卡航班' WHERE id=1"), 'invalid_card_type'],
  'stored count mismatch': [db => run(db, 'DELETE FROM flights WHERE id=1'), 'stored_count_mismatch'],
  'departure outside plan': [db => run(db, "UPDATE flights SET departureTime='2099-03-01 08:00:00.000', arrivalTime='2099-03-01 10:00:00.000' WHERE id=1"), 'departure_date_outside_plan'],
  'duplicate flight': [db => run(db, "INSERT INTO flights (flightNo,origin,destination,departureTime,arrivalTime,cardType,crawledAt,has666Card,has2666Card) SELECT flightNo,origin,destination,departureTime,arrivalTime,cardType,crawledAt,has666Card,has2666Card FROM flights WHERE id=1"), 'duplicate_flight'],
};
for (const [name, [mutate, code]] of Object.entries(invalidFlights)) test(`rejects ${name}`, async t => {
  const f = await fixture(t, mutate);
  const before = digest(f.file);
  const result = audit(f);
  assert.equal(result.status, 1, `${name}: ${result.stdout} ${result.stderr}`);
  assert.match(result.stdout, new RegExp(`FAIL health|fatal=\\d+`));
  assert.match(result.stdout, new RegExp(code));
  assert.match(readFileSync(join(f.dir, 'summary'), 'utf8'), /FAIL health/);
  assert.equal(digest(f.file), before);
});

test('raw or unknown destinations are surfaced as non-fatal accuracy warnings', async t => {
  const f = await fixture(t, db => run(db, "UPDATE flights SET destination='ZZZ' WHERE id=1"));
  const result = audit(f);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /accuracy fatal=0 warnings=2/);
  assert.match(result.stdout, /destination_unknown_airport/);
  assert.match(result.stdout, /destination_raw_airport_code/);
  assert.match(result.stdout, /warning: destination_raw_airport_code/);
});

test('previous snapshot comparison reports total and date-range deltas', async t => {
  const f = await fixture(t);
  const previous = join(f.dir, 'previous.db');
  const db = await new Promise((res, rej) => { const handle = new sqlite.Database(previous, e => e ? rej(e) : res(handle)); });
  await run(db, 'CREATE TABLE flights (departureTime TEXT, crawledAt TEXT)');
  await run(db, "INSERT INTO flights VALUES ('2098-12-31 08:00:00.000','2026-12-13 12:42:32.750'),('2099-01-01 09:00:00.000','2026-12-13 12:42:32.750')");
  await close(db);
  const reportFile = join(f.dir, 'health.json');
  const result = audit(f, ['--previous', previous, '--report', reportFile]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /previous total=2 delta=2 dates=2098-12-31\.\.2099-01-01 latestCrawl=2026-12-13 12:42:32\.750/);
  const saved = JSON.parse(readFileSync(reportFile, 'utf8'));
  assert.equal(saved.previous.total, 2);
  assert.equal(saved.previous.firstDate, '2098-12-31');
});

test('closed snapshots reject sidecars and missing databases are not created', async t => {
  const f = await fixture(t);
  writeFileSync(`${f.file}-wal`, 'sidecar');
  const withSidecar = audit(f);
  assert.equal(withSidecar.status, 1);
  assert.match(withSidecar.stdout, /sidecar/);
  rmSync(`${f.file}-wal`);
  rmSync(f.file);
  const missing = audit(f);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /Missing\/empty\/oversized database/);
  assert(!existsSync(f.file));
});
