// Read-only independent publication gate. No crawler/service imports or database writes.
// Usage: node check-crawl-coverage.cjs <db> --seed
//        node check-crawl-coverage.cjs <db> <taskId> --run-start <ISO> [--closed] [--future-only]
process.env.TZ = 'UTC';
const { statSync, existsSync, appendFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const sqlite = require('sqlite3');
const DAY = 86400000;
const MAX_PAIRS = 50000;
const MAX_LOGS = 10000;
const businessDay = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
const check = (condition, message) => { if (!condition) throw Error(message); };
function timestamp(value, label) {
  check(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value), `${label}: invalid timestamp`);
  const ms = Date.parse(value.replace(' ', 'T') + (/(Z|[+-]\d{2}:\d{2})$/.test(value) ? '' : 'Z'));
  check(Number.isFinite(ms), `${label}: invalid timestamp`); return ms;
}
function json(value, label) {
  check(typeof value === 'string' && Buffer.byteLength(value) <= 1024 * 1024, `${label}: missing/oversized JSON`);
  let parsed; try { parsed = JSON.parse(value); } catch { throw Error(`${label}: malformed JSON`); }
  check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `${label}: expected JSON object`); return parsed;
}
function names(value, label) {
  check(Array.isArray(value) && value.length > 0 && value.length <= MAX_PAIRS, `${label}: missing/oversized list`);
  check(value.every(n => typeof n === 'string' && n.length > 0 && n.length <= 200 && n.trim() === n), `${label}: invalid name`);
  check(new Set(value).size === value.length, `${label}: duplicate entry`); return value;
}
const sameSet = (a, b) => a.length === b.length && a.every(n => b.includes(n));
function summary(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Crawl publication gate\n\n\`\`\`text\n${text.replace(/`/g, "'").slice(0, 12000)}\n\`\`\`\n`);
}
async function recoveryEvidence(source, currentId, all, airports, dates, started, now) {
  check(source && typeof source === 'object' && Number.isSafeInteger(source.parentId) && source.parentId > 0 && source.parentId !== currentId,
    'Invalid recovery source parent');
  check(typeof source.githubRunId === 'string' && /^[1-9]\d{0,19}$/.test(source.githubRunId), 'Invalid recovery source GitHub run');
  const rows = await all('SELECT * FROM crawler_logs WHERE id=?', [source.parentId]);
  check(rows.length === 1, 'Recovery donor missing');
  const donor = rows[0], d = json(donor.details, 'donor details');
  check(donor.parentId === null && donor.taskType === 'refresh_flights' && donor.status === 'failed' && !d.recoverySource,
    'Recovery donor must be an original failed refresh root, not a chained recovery');
  const ds = timestamp(donor.startTime, 'donor startTime'), de = timestamp(donor.endTime, 'donor endTime');
  check(ds <= de && de <= started && now - ds <= DAY, 'Recovery donor is stale or overlaps the new run');
  check(d.executionPlan && sameSet(names(d.executionPlan.airportList, 'donor airports'), airports)
    && sameSet(names(d.executionPlan.dateRange, 'donor dates'), dates), 'Recovery donor plan differs from current enabled airport/date matrix');
  const expected = new Set(dates.flatMap(date => airports.map(origin => JSON.stringify([origin, date]))));
  const children = await all('SELECT * FROM crawler_logs WHERE parentId=? ORDER BY id LIMIT ?', [donor.id, MAX_LOGS + 1]);
  check(children.length > 0 && children.length <= MAX_LOGS, 'Recovery donor child logs missing/oversized');
  const outcomes = new Map(), counts = { expected: expected.size, success: 0, empty: 0, failed: 0, unqueried: 0 };
  const failedChildren = [];
  for (const child of children) {
    check(child.taskType === 'refresh_flights_daily' && ['success', 'failed'].includes(child.status), 'Recovery donor child status invalid');
    const cs = timestamp(child.startTime, 'donor child start'), ce = timestamp(child.endTime, 'donor child end');
    check(ds <= cs && cs <= ce && ce <= de, 'Recovery donor child outside donor execution');
    const detail = json(child.details, 'donor child details'), date = detail.date ?? detail.dateRange?.[0];
    check(dates.includes(date) && (!detail.dateRange || (Array.isArray(detail.dateRange) && detail.dateRange.length === 1 && detail.dateRange[0] === date)), 'Recovery donor child date invalid');
    const declared = names(detail.airports, 'donor child airports');
    check(declared.every(a => airports.includes(a)) && Array.isArray(detail.originResults) && detail.originResults.length === declared.length,
      'Recovery donor child declaration/outcomes incomplete');
    const seen = new Set();
    let failed = false;
    for (const r of detail.originResults) {
      check(r && declared.includes(r.origin) && !seen.has(r.origin) && ['success', 'empty', 'failed'].includes(r.status), 'Recovery donor outcome malformed, duplicate or unqueried');
      seen.add(r.origin);
      check(Number.isSafeInteger(r.count) && r.count >= 0 && Number.isSafeInteger(r.attempts) && r.attempts >= 1 && r.attempts <= 2
        && (r.status === 'success' ? r.count > 0 : r.count === 0), 'Recovery donor count/attempts invalid');
      check(r.errorCode === undefined || (typeof r.errorCode === 'string' && /^[A-Za-z][A-Za-z0-9_:-]{0,63}$/.test(r.errorCode)),
        'Recovery donor errorCode invalid');
      const key = JSON.stringify([r.origin, date]);
      check(expected.has(key) && !outcomes.has(key), 'Recovery donor duplicate/conflicting pair');
      outcomes.set(key, r); counts[r.status]++;
      failed ||= r.status === 'failed';
    }
    check(child.status === (failed ? 'failed' : 'success'), 'Recovery donor child status conflicts with outcomes');
    if (failed) failedChildren.push({
      date,
      keys: detail.originResults.map(r => JSON.stringify([r.origin, date])),
      s: detail.originResults.filter(r => r.status === 'success').length,
      e: detail.originResults.filter(r => r.status === 'empty').length,
      f: detail.originResults.filter(r => r.status === 'failed').length,
    });
  }
  check(outcomes.size === expected.size && counts.failed > 0 && counts.failed <= 32, 'Recovery donor must have complete attempts and 1-32 failed pairs');
  check(d.coverageComplete === false && d.coverageReport?.version === 1 && d.coverageReport.complete === false && d.coverageReport.invalid === 0,
    'Recovery donor coverage flags invalid');
  const reportKeys = ['version', 'expected', 'success', 'empty', 'failed', 'unqueried', 'invalid', 'complete'];
  const sameSample = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  const exactSample = d.coverageReport.incompleteSample;
  const exactCounts = { version: 1, expected: counts.expected, success: counts.success, empty: counts.empty,
    failed: counts.failed, unqueried: counts.unqueried, invalid: 0, complete: false };
  const exactReport = reportKeys.every(key => d.coverageReport[key] === exactCounts[key]);
  const exactSampleOk = Array.isArray(exactSample) && exactSample.length === Math.min(counts.failed, 20)
    && exactSample.every(r => r?.status === 'failed' && outcomes.get(JSON.stringify([r.origin, r.date]))?.status === 'failed');
  if (!(exactReport && exactSampleOk)) {
    // Legacy 12-18 donor: a task-exception day was summarized without originResults, so its pairs were
    // reported unqueried although child logs persisted complete outcomes. Accept only an exact summary
    // reconstructable by collapsing failed child days or from validated taskResults.
    const stored = d.coverageReport;
    const ds = counts.success - stored.success, de = counts.empty - stored.empty, df = counts.failed - stored.failed;
    const planOrigins = names(d.executionPlan.airportList, 'donor airports');
    const planDates = names(d.executionPlan.dateRange, 'donor dates');
    let legacyAccepted = false;
    if (ds >= 0 && de >= 0 && df >= 0 && stored.unqueried === ds + de + df
      && stored.expected === counts.expected && stored.invalid === 0 && stored.complete === false) {
      const suffix = failedChildren.map(() => ({ s: 0, e: 0, f: 0 }));
      for (let i = failedChildren.length - 1; i >= 0; i--) {
        suffix[i] = { s: failedChildren[i].s, e: failedChildren[i].e, f: failedChildren[i].f };
        if (i + 1 < failedChildren.length) {
          suffix[i].s += suffix[i + 1].s; suffix[i].e += suffix[i + 1].e; suffix[i].f += suffix[i + 1].f;
        }
      }
      const picked = new Set();
      let visited = 0;
      const search = (index, rs, re, rf) => {
        if (rs > ds || re > de || rf > df || ++visited > 500000) return false;
        if (index === failedChildren.length) {
          if (rs !== ds || re !== de || rf !== df) return false;
          const collapsed = new Set();
          for (const group of picked) for (const key of group.keys) collapsed.add(key);
          const legacyCounts = { expected: expected.size, success: 0, empty: 0, failed: 0, unqueried: 0 };
          const legacySample = [];
          for (const date of planDates) for (const origin of planOrigins) {
            const key = JSON.stringify([origin, date]);
            const status = collapsed.has(key) ? 'unqueried' : outcomes.get(key).status;
            legacyCounts[status]++;
            if ((status === 'failed' || status === 'unqueried') && legacySample.length < 20) {
              legacySample.push({ origin, date, status });
            }
          }
          const legacyReport = { version: 1, ...legacyCounts, invalid: 0, complete: false };
          return reportKeys.every(key => stored[key] === legacyReport[key]) && sameSample(stored.incompleteSample, legacySample);
        }
        if (rs + suffix[index].s < ds || re + suffix[index].e < de || rf + suffix[index].f < df) return false;
        if (search(index + 1, rs, re, rf)) return true;
        const candidate = failedChildren[index];
        picked.add(candidate);
        const found = search(index + 1, rs + candidate.s, re + candidate.e, rf + candidate.f);
        picked.delete(candidate);
        return found;
      };
      if ((ds || de || df) && search(0, 0, 0, 0)) legacyAccepted = true;
    }
    if (!legacyAccepted) {
      const tasks = d.taskResults;
      check(Array.isArray(tasks) && tasks.length > 0 && tasks.length <= 10000, 'Recovery donor report mismatch');
      for (const task of tasks) {
        check(task && typeof task === 'object' && typeof task.date === 'string' && dates.includes(task.date),
          'Recovery donor taskResult invalid');
        if (Object.prototype.hasOwnProperty.call(task, 'originResults')) {
          check(Array.isArray(task.originResults) && task.originResults.length > 0 && task.originResults.length <= airports.length,
            'Recovery donor taskResult outcomes invalid');
          const local = new Set();
          for (const row of task.originResults) {
            check(row && typeof row === 'object' && airports.includes(row.origin) && !local.has(row.origin),
              'Recovery donor taskResult origin invalid');
            local.add(row.origin);
            const expectedRow = outcomes.get(JSON.stringify([row.origin, task.date]));
            check(expectedRow && expectedRow.status === row.status && expectedRow.count === row.count
              && expectedRow.attempts === row.attempts, 'Recovery donor taskResult disagrees with child evidence');
          }
        } else {
          check(task.success === false && task.count === 0 && task.fullySucceeded !== true,
            'Recovery donor collapsed taskResult invalid');
          check([...outcomes].some(([key, row]) => row.status === 'failed' && JSON.parse(key)[1] === task.date),
            'Recovery donor collapsed taskResult lacks failed child evidence');
        }
      }
      const pairs = new Map();
      for (const key of expected) { const [origin, date] = JSON.parse(key); pairs.set(key, { origin, date, status: 'unqueried', count: 0, attempts: 0 }); }
      const seen = new Set(); let invalid = 0;
      for (const task of tasks) for (const row of task.originResults || []) {
        const key = JSON.stringify([row.origin, task.date]);
        if (!pairs.has(key) || seen.has(key)) { invalid++; continue; }
        seen.add(key); pairs.set(key, row);
      }
      const legacyCounts = { expected: pairs.size, success: 0, empty: 0, failed: 0, unqueried: 0 };
      for (const row of pairs.values()) legacyCounts[row.status]++;
      const legacySample = [...pairs].filter(([, row]) => row.status === 'failed' || row.status === 'unqueried').slice(0, 20)
        .map(([key, row]) => { const [origin, date] = JSON.parse(key); return { origin, date, status: row.status }; });
      check(invalid === 0 && legacyCounts.unqueried > 0, 'Recovery donor legacy report shape invalid');
      const legacyReport = { version: 1, ...legacyCounts, invalid: 0, complete: false };
      check(reportKeys.every(key => stored[key] === legacyReport[key]) && sameSample(stored.incompleteSample, legacySample),
        'Recovery donor report mismatch');
    }
  }
  return { started: ds, ended: de, confirmed: new Map([...outcomes].filter(([, r]) => r.status === 'success' || r.status === 'empty')) };
}
async function main() {
  const args = process.argv.slice(2), file = resolve(args.shift() || '');
  const seed = args.includes('--seed'), closed = seed || args.includes('--closed'), future = args.includes('--future-only');
  const allowed = new Set(['--seed', '--closed', '--future-only', '--run-start']);
  const idArg = seed ? null : args.shift();
  let runStart;
  for (let i = 0; i < args.length; i++) {
    check(allowed.has(args[i]), 'Unknown argument');
    if (args[i] === '--run-start') runStart = timestamp(args[++i], 'run-start');
  }
  check(statSync(file).isFile() && statSync(file).size > 0 && statSync(file).size <= 512 * 1024 * 1024, 'Missing/empty/oversized database');
  if (closed) for (const suffix of ['-wal', '-shm', '-journal']) check(!existsSync(file + suffix), `Closed snapshot has ${suffix} sidecar`);
  // Closed means the caller stopped writers and verified no sidecars; immutable avoids creating a new empty WAL/SHM.
  // Live auditing deliberately uses ordinary readonly mode so committed WAL is not ignored.
  const uri = closed ? `${pathToFileURL(file).href}?immutable=1` : file;
  const flags = sqlite.OPEN_READONLY | (closed ? sqlite.OPEN_URI : 0);
  const db = await new Promise((res, rej) => { const d = new sqlite.Database(uri, flags, e => e ? rej(e) : res(d)); });
  db.configure('busyTimeout', 2000);
  const all = (sql, params = []) => new Promise((res, rej) => db.all(sql, params, (e, rows) => e ? rej(e) : res(rows)));
  let transaction = false;
  try {
    await all('BEGIN'); transaction = true; // Consistent read snapshot, including committed WAL on a live database.
    const integrity = await all('PRAGMA integrity_check(1)');
    check(integrity.length === 1 && Object.values(integrity[0])[0] === 'ok', 'SQLite integrity check failed');
    const airportRows = await all('SELECT name, enableCrawl FROM airports LIMIT 2001');
    check(airportRows.length <= 2000, 'Airport seed exceeds bound');
    check(airportRows.every(a => a.enableCrawl === 0 || a.enableCrawl === 1), 'Malformed airport enableCrawl');
    names(airportRows.map(a => a.name), 'airport seed');
    const airports = names(airportRows.filter(a => a.enableCrawl === 1).map(a => a.name), 'enabled airports');
    if (seed) { summary(`PASS persisted seed: ${airports.length} enabled airports; SQLite integrity=ok; closed snapshot`); return; }
    check(/^\d+$/.test(idArg || '') && Number.isSafeInteger(Number(idArg)) && Number(idArg) > 0, 'Expected exact positive refresh taskId');
    const now = Date.now();
    check(Number.isFinite(runStart) && runStart <= now && now - runStart <= DAY, 'Missing/future/stale run-start');
    const parents = await all('SELECT * FROM crawler_logs WHERE id=?', [Number(idArg)]);
    check(parents.length === 1, `Parent ${idArg} missing`);
    const parent = parents[0];
    const p = json(parent.details, 'parent details');
    const compact = Object.fromEntries(['expected', 'success', 'empty', 'failed', 'unqueried'].map(key => [key,
      Number.isSafeInteger(p.coverageReport?.[key]) ? p.coverageReport[key] : 'unknown']));
    const sample = (Array.isArray(p.coverageReport?.incompleteSample) ? p.coverageReport.incompleteSample : [])
      .filter(r => typeof r?.origin === 'string' && typeof r?.date === 'string' && ['failed', 'unqueried'].includes(r.status)).slice(0, 20)
      .map(r => ({ origin: r.origin.slice(0, 200), date: r.date.slice(0, 10), status: r.status }));
    check(parent.parentId === null && parent.taskType === 'refresh_flights' && parent.status === 'success',
      `Parent is not a successful refresh root; coverage=${JSON.stringify(compact)}; gaps=${JSON.stringify(sample)}`);
    const started = timestamp(parent.startTime, 'parent startTime'), ended = timestamp(parent.endTime, 'parent endTime');
    check(started >= runStart && started <= ended && ended <= now && now - started <= DAY, 'Parent is old/stale/future or from another run');
    const plan = p.executionPlan;
    check(plan && typeof plan === 'object', 'Parent executionPlan missing');
    check(sameSet(names(plan.airportList, 'plan airports'), airports), 'Plan does not equal enabled airport seed');
    const dates = names(plan.dateRange, 'plan dates');
    check(dates.length <= 31 && dates.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d), 'Invalid dateRange');
    const ordered = [...dates].sort();
    check(airports.length * dates.length <= MAX_PAIRS, 'Coverage matrix exceeds bound');
    const donor = p.recoverySource ? await recoveryEvidence(p.recoverySource, parent.id, all, airports, dates, started, now) : null;
    const dateReference = donor ? donor.started : runStart;
    check(ordered.every((d, i) => d > businessDay(dateReference) && (!i || Date.parse(d) - Date.parse(ordered[i - 1]) === DAY)), 'Plan dates must be consecutive and strictly after source run Beijing today');
    const expected = new Set(dates.flatMap(date => airports.map(origin => JSON.stringify([origin, date]))));
    const children = await all('SELECT * FROM crawler_logs WHERE parentId=? ORDER BY id LIMIT ?', [parent.id, MAX_LOGS + 1]);
    check(children.length > 0 && children.length <= MAX_LOGS, 'Missing/oversized child logs');
    const outcomes = new Map(donor?.confirmed), reused = new Set(outcomes.keys());
    const counts = { expected: expected.size, success: 0, empty: 0, failed: 0, unqueried: 0 };
    for (const row of outcomes.values()) counts[row.status]++;
    const problems = []; let problemCount = 0;
    const problem = message => { problemCount++; if (problems.length < 20) problems.push(message); };
    for (const c of children) {
      check(c.taskType === 'refresh_flights_daily' && c.status === 'success', `Child ${c.id}: not a successful daily task`);
      const cs = timestamp(c.startTime, `child ${c.id} startTime`), ce = timestamp(c.endTime, `child ${c.id} endTime`);
      check(cs >= started && cs <= ce && ce <= ended, `Child ${c.id}: outside exact parent execution`);
      const d = json(c.details, `child ${c.id} details`);
      check(!d.dateRange || (Array.isArray(d.dateRange) && d.dateRange.length === 1), `Child ${c.id}: not a single date`);
      const date = d.date ?? d.dateRange?.[0];
      check(dates.includes(date) && (!d.dateRange || d.dateRange[0] === date), `Child ${c.id}: unknown/conflicting date`);
      const declared = names(d.airports, `child ${c.id} airports`);
      check(declared.every(a => airports.includes(a)), `Child ${c.id}: unexpected declared airport`);
      check(Array.isArray(d.originResults) && d.originResults.length === declared.length, `Child ${c.id}: incomplete originResults`);
      const seen = new Set();
      for (const r of d.originResults) {
        check(r && typeof r === 'object' && declared.includes(r.origin) && !seen.has(r.origin), `Child ${c.id}: malformed/duplicate origin`);
        seen.add(r.origin);
        check(['success', 'empty', 'failed', 'unqueried'].includes(r.status), `Child ${c.id}: unrecognised status`);
        check(Number.isSafeInteger(r.count) && r.count >= 0 && Number.isSafeInteger(r.attempts) && r.attempts >= 0 && r.attempts <= 2, `Child ${c.id}: invalid count/attempts`);
        check((r.status !== 'success' || (r.count > 0 && r.attempts > 0)) && (r.status !== 'empty' || (r.count === 0 && r.attempts > 0)), `Child ${c.id}: inconsistent status/count`);
        const key = JSON.stringify([r.origin, date]);
        check(expected.has(key) && !outcomes.has(key), `Duplicate/conflicting/unexpected final pair ${key}`);
        outcomes.set(key, r); counts[r.status]++;
        if (r.status !== 'success' && r.status !== 'empty') problem(`${r.origin} / ${date}: ${r.status}`);
      }
    }
    for (const key of expected) if (!outcomes.has(key)) { counts.unqueried++; problem(`Missing final pair ${key}`); }
    if (p.coverageComplete !== true || p.coverageReport?.version !== 1 || p.coverageReport.complete !== true) problem('Parent complete coverage flags missing/false');
    for (const [key, count] of Object.entries(counts)) if (p.coverageReport?.[key] !== count) problem(`Parent report inconsistent: ${key}, reconstructed=${count}`);
    const auditDates = future ? dates.filter(date => date > businessDay(now)) : dates;
    check(auditDates.length > 0, 'No future covered dates remain for publication');
    // Aggregate stored rows, not raw fetched count: duplicate card results may have been deduplicated.
    const rows = await all(`SELECT origin, substr(departureTime,1,10) AS date, count(*) AS count,
      min(julianday(crawledAt)) AS oldest, max(julianday(crawledAt)) AS newest,
      sum(CASE WHEN julianday(crawledAt) IS NULL OR julianday(departureTime) IS NULL THEN 1 ELSE 0 END) AS invalid
      FROM flights WHERE substr(departureTime,1,10) >= ? AND substr(departureTime,1,10) <= ?
      GROUP BY origin, substr(departureTime,1,10) LIMIT ?`, [ordered[0], ordered.at(-1), MAX_PAIRS + 1]);
    check(rows.length <= MAX_PAIRS, 'Flight groups exceed bound');
    const stored = new Map(rows.map(r => [JSON.stringify([r.origin, r.date]), r]));
    const jd = ms => ms / DAY + 2440587.5;
    for (const key of expected) {
      const [origin, date] = JSON.parse(key); if (!auditDates.includes(date)) continue;
      const r = outcomes.get(key), row = stored.get(key);
      if (r?.status === 'empty' && row?.count) problem(`${origin} / ${date}: empty outcome still has ${row.count} stored rows`);
      const oldestAllowed = donor && reused.has(key) ? donor.started : started;
      const newestAllowed = donor && reused.has(key) ? donor.ended : now;
      if (r?.status === 'success' && (!row?.count || row.invalid || row.oldest < jd(oldestAllowed) - 1e-8 || row.newest > jd(newestAllowed) + 1e-8)) problem(`${origin} / ${date}: missing/invalid/stale/future stored flight evidence`);
    }
    const totals = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ');
    check(problemCount === 0 && counts.success + counts.empty === counts.expected,
      `Coverage rejected: ${totals}; ${problemCount} issue(s)\n${problems.join('\n')}${problemCount > problems.length ? '\n(additional issues omitted)' : ''}`);
    summary(`PASS parent=${idArg} ${totals}; audited future dates=${auditDates.length}; run-start=${new Date(runStart).toISOString()}; started=${parent.startTime}; ended=${parent.endTime}${donor ? `; recovery-source=${p.recoverySource.parentId}; reused=${reused.size}; repaired=${expected.size - reused.size}` : ''}`);
  } finally {
    if (transaction) await all('ROLLBACK');
    await new Promise((res, rej) => db.close(e => e ? rej(e) : res()));
  }
}
const timer = setTimeout(() => { summary('FAIL audit exceeded 30-second deadline'); process.exit(1); }, 30000);
main().catch(error => { summary(`FAIL ${String(error.message).slice(0, 11000)}`); process.exitCode = 1; }).finally(() => clearTimeout(timer));
