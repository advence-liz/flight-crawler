// Read-only independent accuracy/stability audit for a published crawl snapshot.
// Usage: node audit-crawl-health.cjs <db> <taskId> [--closed] [--expect-strategy json|dom]
//        [--previous <db>] [--report <json>]
process.env.TZ = 'UTC';
const { statSync, existsSync, writeFileSync, appendFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const sqlite = require('sqlite3');

const ALLOWED_CARDS = new Set(['666权益卡航班', '2666权益卡航班']);
const MAX_ROWS = 200000;
const check = (condition, message) => { if (!condition) throw Error(message); };

function parseDbTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value)) return NaN;
  const normalized = value.includes('T') ? value : value.replace(' ', 'T');
  const withZone = /(Z|[+-]\d{2}:\d{2})$/.test(normalized) ? normalized : `${normalized}Z`;
  return Date.parse(withZone);
}

function jsonObject(value, label) {
  check(typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 1024 * 1024, `${label}: missing/oversized JSON`);
  let parsed;
  try { parsed = JSON.parse(value); } catch { throw Error(`${label}: malformed JSON`); }
  check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `${label}: expected JSON object`);
  return parsed;
}

function inferStrategy(plan) {
  if (plan?.strategy === 'json' || plan?.strategy === 'dom') return plan.strategy;
  if (plan?.maxQueryConcurrency === 4 && plan?.queryStartIntervalMs === 550) return 'json';
  if (plan?.maxQueryConcurrency === 30 && plan?.queryStartIntervalMs === 0) return 'dom';
  if (plan?.dateConcurrency === 10 && plan?.airportConcurrency === 3) return 'dom-legacy';
  return 'unknown';
}

function percentile(sorted, fraction) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function cardTokens(cardType) {
  if (cardType === '全部') return new Set(ALLOWED_CARDS);
  if (typeof cardType !== 'string' || !cardType.trim()) return null;
  const tokens = cardType.split(',').map(token => token.trim());
  if (!tokens.length || tokens.some(token => !ALLOWED_CARDS.has(token)) || new Set(tokens).size !== tokens.length) return null;
  return new Set(tokens);
}

async function openDatabase(file, closed) {
  check(existsSync(file) && statSync(file).isFile() && statSync(file).size > 0 && statSync(file).size <= 512 * 1024 * 1024,
    'Missing/empty/oversized database');
  if (closed) for (const suffix of ['-wal', '-shm', '-journal']) check(!existsSync(file + suffix), `Closed snapshot has ${suffix} sidecar`);
  const uri = closed ? `${pathToFileURL(file).href}?immutable=1` : file;
  const flags = sqlite.OPEN_READONLY | (closed ? sqlite.OPEN_URI : 0);
  const db = await new Promise((res, rej) => { const handle = new sqlite.Database(uri, flags, error => error ? rej(error) : res(handle)); });
  db.configure('busyTimeout', 2000);
  const all = (sql, params = []) => new Promise((res, rej) => db.all(sql, params, (error, rows) => error ? rej(error) : res(rows)));
  const get = (sql, params = []) => new Promise((res, rej) => db.get(sql, params, (error, row) => error ? rej(error) : res(row)));
  return {
    all, get,
    close: () => new Promise((res, rej) => db.close(error => error ? rej(error) : res())),
  };
}

async function collectOutcomes(db, parent) {
  const details = jsonObject(parent.details, 'parent details');
  const plan = details.executionPlan;
  check(plan && typeof plan === 'object' && Array.isArray(plan.dateRange) && Array.isArray(plan.airportList),
    'Parent executionPlan missing dates/airports');
  const dates = plan.dateRange, airports = plan.airportList;
  check(dates.length > 0 && new Set(dates).size === dates.length
    && dates.every(date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)), 'Plan dateRange invalid');
  check(airports.length > 0 && new Set(airports).size === airports.length
    && airports.every(name => typeof name === 'string' && name.trim() === name), 'Plan airportList invalid');
  const dateSet = new Set(dates), airportSet = new Set(airports);
  const expected = dates.length * airports.length;
  const report = details.coverageReport;
  check(report && typeof report === 'object' && report.complete === true
    && report.failed === 0 && report.unqueried === 0, 'Coverage report is not complete');
  check(report.expected === expected && report.success + report.empty === expected,
    'Coverage report totals disagree with execution plan');

  const outcomes = new Map();
  const errorCodes = {};
  const childDurations = [];
  const loadChildren = async (parentId, replace) => {
    const children = await db.all('SELECT details,startTime,endTime FROM crawler_logs WHERE parentId=? ORDER BY id', [parentId]);
    check(children.length > 0, `Parent ${parentId} has no child logs`);
    for (const child of children) {
      const detail = jsonObject(child.details, `child of ${parentId} details`);
      const date = detail.date ?? detail.dateRange?.[0];
      check(typeof date === 'string' && Array.isArray(detail.originResults), `Child of ${parentId} details malformed`);
      const duration = parseDbTime(child.endTime) - parseDbTime(child.startTime);
      if (Number.isFinite(duration) && duration >= 0) childDurations.push(duration);
      for (const result of detail.originResults) {
        check(result && typeof result.origin === 'string' && typeof result.status === 'string', `Child result of ${parentId} malformed`);
        if (typeof result.errorCode === 'string' && result.errorCode) {
          errorCodes[result.errorCode] = (errorCodes[result.errorCode] || 0) + 1;
        }
        if (!replace && result.status !== 'success' && result.status !== 'empty') continue;
        const key = JSON.stringify([result.origin, date]);
        check(!replace || !outcomes.has(key), `Duplicate final outcome ${key}`);
        outcomes.set(key, {
          origin: result.origin, date, status: result.status,
          count: Number(result.count || 0), attempts: Number(result.attempts || 0),
        });
      }
    }
  };
  let donorStarted = null;
  if (details.recoverySource?.parentId) {
    const donorParent = await db.get('SELECT startTime FROM crawler_logs WHERE id=?', [details.recoverySource.parentId]);
    const donorStartMs = parseDbTime(donorParent?.startTime);
    if (Number.isFinite(donorStartMs)) donorStarted = donorStartMs;
    await loadChildren(details.recoverySource.parentId, false);
  }
  await loadChildren(parent.id, true);

  check(outcomes.size === expected, `Final outcomes ${outcomes.size} != expected ${expected}`);
  const coverage = { expected, success: 0, empty: 0, failed: 0, unqueried: 0 };
  const attempts = { once: 0, twice: 0, retried: 0, other: 0 };
  for (const outcome of outcomes.values()) {
    if (!dateSet.has(outcome.date)) outcome.invalidDate = true;
    if (!airportSet.has(outcome.origin)) outcome.invalidOrigin = true;
    if (outcome.status === 'success' || outcome.status === 'empty') coverage[outcome.status]++;
    else coverage.failed++;
    if (outcome.attempts === 1) attempts.once++;
    else if (outcome.attempts === 2) { attempts.twice++; attempts.retried++; }
    else attempts.other++;
  }
  check(coverage.success === report.success && coverage.empty === report.empty,
    'Reconstructed coverage disagrees with parent report');
  return {
    details, plan, dates, airports, dateSet, airportSet, expected, report, outcomes, coverage, attempts,
    errorCodes, childDurations, recoverySource: details.recoverySource?.parentId ?? null, donorStarted,
  };
}

function auditFlights(rows, airports, planInfo) {
  const airportNames = new Set(airports);
  const issues = {}, warnings = {}, issueSamples = [], warningSamples = [];
  const add = (bucket, samples, code, detail) => {
    bucket[code] = (bucket[code] || 0) + 1;
    if (samples.length < 12) samples.push(`${code}: ${detail}`);
  };
  const issue = (code, detail) => add(issues, issueSamples, code, detail);
  const warning = (code, detail) => add(warnings, warningSamples, code, detail);

  const seen = new Set();
  const storedByPair = new Map();
  const dates = new Set();
  const cards = { only666: 0, only2666: 0, both: 0, other: 0 };
  let firstDate = null, lastDate = null;
  check(rows.length <= MAX_ROWS, 'Flights exceed audit bound');

  for (const row of rows) {
    const label = `${row.flightNo || '(missing)'} ${row.origin || '(missing)'}->${row.destination || '(missing)'} ${row.departureTime || '(missing)'}`;
    if (typeof row.flightNo !== 'string' || !/^[A-Z0-9]{2}\d{3,4}$/.test(row.flightNo)) issue('invalid_flight_no', label);
    if (typeof row.origin !== 'string' || !row.origin.trim() || row.origin !== row.origin.trim()) issue('invalid_origin', label);
    if (typeof row.destination !== 'string' || !row.destination.trim() || row.destination !== row.destination.trim()) issue('invalid_destination', label);
    if (row.origin && row.origin === row.destination) issue('origin_equals_destination', label);
    if (!planInfo.airportSet.has(row.origin)) issue('origin_outside_plan', label);
    if (!airportNames.has(row.origin)) issue('origin_unknown_airport', label);
    if (!airportNames.has(row.destination)) warning('destination_unknown_airport', label);
    if (typeof row.destination === 'string' && /^[A-Z]{3}$/.test(row.destination)) warning('destination_raw_airport_code', label);

    const dep = parseDbTime(row.departureTime), arr = parseDbTime(row.arrivalTime), crawled = parseDbTime(row.crawledAt);
    if (!Number.isFinite(dep) || !Number.isFinite(arr) || !Number.isFinite(crawled)) issue('invalid_timestamp', label);
    if (Number.isFinite(dep) && Number.isFinite(arr)) {
      if (arr < dep) issue('arrival_before_departure', label);
      else if (arr - dep > 48 * 3600000) issue('flight_duration_excessive', label);
    }
    const depDate = typeof row.departureTime === 'string' ? row.departureTime.slice(0, 10) : '';
    if (!planInfo.dateSet.has(depDate)) issue('departure_date_outside_plan', label);
    if (depDate) {
      dates.add(depDate);
      if (!firstDate || depDate < firstDate) firstDate = depDate;
      if (!lastDate || depDate > lastDate) lastDate = depDate;
    }

    const tokens = cardTokens(row.cardType);
    if (!tokens) issue('invalid_card_type', label);
    else {
      if (tokens.has('666权益卡航班') && tokens.has('2666权益卡航班')) cards.both++;
      else if (tokens.has('666权益卡航班')) cards.only666++;
      else cards.only2666++;
      const flag666 = row.has666Card === 1 || row.has666Card === true;
      const flag2666 = row.has2666Card === 1 || row.has2666Card === true;
      const valid666 = row.has666Card === 0 || row.has666Card === 1 || typeof row.has666Card === 'boolean';
      const valid2666 = row.has2666Card === 0 || row.has2666Card === 1 || typeof row.has2666Card === 'boolean';
      if (!valid666 || !valid2666 || flag666 !== tokens.has('666权益卡航班') || flag2666 !== tokens.has('2666权益卡航班')) {
        issue('card_flag_mismatch', label);
      }
    }

    const key = JSON.stringify([row.flightNo, row.origin, row.destination, row.departureTime, row.cardType]);
    if (seen.has(key)) issue('duplicate_flight', label);
    else seen.add(key);
    const pair = JSON.stringify([row.origin, depDate]);
    storedByPair.set(pair, (storedByPair.get(pair) || 0) + 1);
  }

  let reported = 0;
  for (const [key, outcome] of planInfo.outcomes) {
    if (outcome.invalidDate) issue('outcome_date_outside_plan', key);
    if (outcome.invalidOrigin) issue('outcome_origin_outside_plan', key);
    if (outcome.status === 'success') reported += outcome.count;
    const stored = storedByPair.get(key) || 0;
    if (outcome.status === 'empty' && stored !== 0) issue('empty_pair_has_rows', `${key} stored=${stored}`);
    if (outcome.status === 'success' && stored !== outcome.count) issue('stored_count_mismatch', `${key} reported=${outcome.count} stored=${stored}`);
    if (outcome.status === 'failed') issue('failed_outcome', key);
  }
  for (const [key, count] of storedByPair) {
    const outcome = planInfo.outcomes.get(key);
    if (!outcome) issue('unexpected_stored_rows', `${key} stored=${count}`);
    else if (outcome.status === 'empty' && count) { /* reported above */ }
  }

  return {
    total: rows.length, reported, firstDate, lastDate, distinctDates: dates.size, cards,
    issues, warnings, issueSamples, warningSamples, storedByPair,
  };
}

async function auditSnapshot(file, parentId, closed) {
  const db = await openDatabase(file, closed);
  let inTransaction = false;
  try {
    await db.all('BEGIN');
    inTransaction = true;
    const integrity = await db.all('PRAGMA integrity_check(1)');
    check(integrity.length === 1 && Object.values(integrity[0])[0] === 'ok', 'SQLite integrity check failed');
    const parent = await db.get('SELECT id,parentId,taskType,status,details,startTime,endTime FROM crawler_logs WHERE id=?', [Number(parentId)]);
    check(parent, `Parent ${parentId} missing`);
    check(parent.parentId === null && parent.taskType === 'refresh_flights' && parent.status === 'success',
      'Parent is not a successful refresh root');
    const started = parseDbTime(parent.startTime), ended = parseDbTime(parent.endTime);
    check(Number.isFinite(started) && Number.isFinite(ended) && started <= ended, 'Parent timestamps invalid');
    const planInfo = await collectOutcomes(db, parent);
    const airportRows = await db.all('SELECT name FROM airports LIMIT 5000');
    check(airportRows.length > 0 && airportRows.length <= 4000, 'Airport table missing/oversized');
    const flightRows = await db.all(
      'SELECT flightNo,origin,destination,departureTime,arrivalTime,cardType,crawledAt,has666Card,has2666Card FROM flights LIMIT ?',
      [MAX_ROWS + 1],
    );
    const flights = auditFlights(flightRows, airportRows.map(row => row.name), planInfo);
    const childDurations = [...planInfo.childDurations].sort((a, b) => a - b);
    const spanStart = planInfo.donorStarted === null ? started : Math.min(started, planInfo.donorStarted);
    const effectiveDurationMs = ended - spanStart;
    return {
      planInfo,
      started, ended,
      durationMs: ended - started,
      effectiveDurationMs,
      report: {
        parentId: Number(parentId),
        strategy: inferStrategy(planInfo.plan),
        strategyEvidence: {
          explicit: planInfo.plan.strategy ?? null,
          dateConcurrency: planInfo.plan.dateConcurrency ?? null,
          airportConcurrency: planInfo.plan.airportConcurrency ?? null,
          maxQueryConcurrency: planInfo.plan.maxQueryConcurrency ?? null,
          queryStartIntervalMs: planInfo.plan.queryStartIntervalMs ?? null,
        },
        recoverySource: planInfo.recoverySource,
        startedAt: new Date(started).toISOString(),
        endedAt: new Date(ended).toISOString(),
        durationMs: ended - started,
        effectiveDurationMs,
        throughputPairsPerMinute: effectiveDurationMs > 0 ? Number((planInfo.expected / (effectiveDurationMs / 60000)).toFixed(2)) : null,
        coverage: planInfo.coverage,
        attempts: planInfo.attempts,
        errorCodes: planInfo.errorCodes,
        workerTasks: {
          count: childDurations.length,
          medianMs: percentile(childDurations, 0.5),
          p95Ms: percentile(childDurations, 0.95),
          maxMs: childDurations.length ? childDurations[childDurations.length - 1] : null,
        },
        flights: {
          stored: flights.total,
          reported: flights.reported,
          firstDate: flights.firstDate,
          lastDate: flights.lastDate,
          distinctDates: flights.distinctDates,
          cards: flights.cards,
        },
        accuracy: {
          issues: flights.issues,
          warnings: flights.warnings,
          issueSamples: flights.issueSamples,
          warningSamples: flights.warningSamples,
        },
        previous: null,
      },
    };
  } finally {
    if (inTransaction) await db.all('ROLLBACK').catch(() => {});
    await db.close().catch(() => {});
  }
}

async function summarizePrevious(file) {
  if (!file) return null;
  const db = await openDatabase(file, true);
  let inTransaction = false;
  try {
    await db.all('BEGIN');
    inTransaction = true;
    const row = await db.get(`SELECT COUNT(*) AS total, MIN(substr(departureTime,1,10)) AS firstDate,
      MAX(substr(departureTime,1,10)) AS lastDate, MAX(crawledAt) AS latestCrawl FROM flights`);
    return { total: row?.total ?? 0, firstDate: row?.firstDate ?? null, lastDate: row?.lastDate ?? null, latestCrawl: row?.latestCrawl ?? null };
  } finally {
    if (inTransaction) await db.all('ROLLBACK').catch(() => {});
    await db.close().catch(() => {});
  }
}

function summarize(result, expectStrategy) {
  const { report } = result;
  const fatal = Object.values(report.accuracy.issues).reduce((sum, count) => sum + count, 0);
  const warnings = Object.values(report.accuracy.warnings).reduce((sum, count) => sum + count, 0);
  const strategyOk = !expectStrategy || report.strategy === expectStrategy;
  const passed = fatal === 0 && strategyOk;
  const lines = [
    `${passed ? 'PASS' : 'FAIL'} health parent=${report.parentId} strategy=${report.strategy}`
      + `${expectStrategy ? ` expectedStrategy=${expectStrategy}` : ''}`
      + ` expected=${report.coverage.expected} success=${report.coverage.success} empty=${report.coverage.empty}`
      + ` failed=${report.coverage.failed} unqueried=${report.coverage.unqueried}`,
    `duration=${(report.durationMs / 1000).toFixed(1)}s`
      + `${report.effectiveDurationMs !== report.durationMs ? ` span=${(report.effectiveDurationMs / 1000).toFixed(1)}s` : ''}`
      + ` pairs/min=${report.throughputPairsPerMinute ?? 'n/a'}`
      + ` attempts(once/twice/other)=${report.attempts.once}/${report.attempts.twice}/${report.attempts.other}`
      + ` errorCodes=${JSON.stringify(report.errorCodes)}`,
    `flights stored=${report.flights.stored} reported=${report.flights.reported}`
      + ` dates=${report.flights.firstDate ?? 'none'}..${report.flights.lastDate ?? 'none'} distinctDates=${report.flights.distinctDates}`
      + ` cards(666only/2666only/both)=${report.flights.cards.only666}/${report.flights.cards.only2666}/${report.flights.cards.both}`,
    `accuracy fatal=${fatal} warnings=${warnings}`
      + `${fatal ? ` issues=${JSON.stringify(report.accuracy.issues)}` : ''}`
      + `${warnings ? ` warningCodes=${JSON.stringify(report.accuracy.warnings)}` : ''}`,
    `workers tasks=${report.workerTasks.count} medianMs=${report.workerTasks.medianMs ?? 'n/a'}`
      + ` p95Ms=${report.workerTasks.p95Ms ?? 'n/a'} maxMs=${report.workerTasks.maxMs ?? 'n/a'}`
      + `${report.recoverySource ? ` recoverySource=${report.recoverySource}` : ''}`,
    report.previous
      ? `previous total=${report.previous.total} delta=${report.flights.stored - report.previous.total}`
        + ` dates=${report.previous.firstDate ?? 'none'}..${report.previous.lastDate ?? 'none'}`
        + ` latestCrawl=${report.previous.latestCrawl ?? 'none'}`
      : 'previous unavailable',
  ];
  if (!strategyOk) lines.push(`strategy mismatch: plan reported ${report.strategy}, expected ${expectStrategy}`);
  for (const sample of report.accuracy.issueSamples) lines.push(`issue: ${sample}`);
  for (const sample of report.accuracy.warningSamples.slice(0, 5)) lines.push(`warning: ${sample}`);
  return { passed, fatal, warnings, lines };
}

function emit(lines) {
  const text = lines.join('\n');
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Crawl accuracy & stability audit\n\n\`\`\`text\n${text.replace(/`/g, "'").slice(0, 12000)}\n\`\`\`\n`);
  }
}

async function main() {
  let reportFile = null;
  let taskId = 'unknown';
  try {
    const args = process.argv.slice(2);
    const file = resolve(args.shift() || '');
    taskId = args.shift();
    let closed = false, expectStrategy = null, previousFile = null;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--closed') closed = true;
      else if (arg === '--expect-strategy') {
        expectStrategy = args[++i];
        check(['json', 'dom'].includes(expectStrategy), 'Invalid expected strategy');
      } else if (arg === '--previous') previousFile = resolve(args[++i] || '');
      else if (arg === '--report') reportFile = resolve(args[++i] || '');
      else throw Error(`Unknown argument: ${arg}`);
    }
    check(/^[1-9]\d*$/.test(taskId || '') && Number.isSafeInteger(Number(taskId)), 'Expected positive refresh taskId');
    const result = await auditSnapshot(file, taskId, closed);
    try {
      const previous = await summarizePrevious(previousFile);
      if (previous) result.report.previous = previous;
    } catch (error) {
      result.report.accuracy.warnings.previous_unavailable = 1;
      result.report.accuracy.warningSamples.push(`previous_unavailable: ${error.message}`);
    }
    const summary = summarize(result, expectStrategy);
    result.report.passed = summary.passed;
    if (reportFile) writeFileSync(reportFile, `${JSON.stringify(result.report, null, 2)}\n`);
    emit(summary.lines);
    if (!summary.passed) process.exitCode = 1;
  } catch (error) {
    if (reportFile) {
      try {
        const failure = { version: 1, passed: false, parentId: Number(taskId), error: String(error.message).slice(0, 4000) };
        writeFileSync(reportFile, `${JSON.stringify(failure, null, 2)}\n`);
      } catch { /* report writing is best effort on failure */ }
    }
    emit([`FAIL health parent=${taskId} error=${String(error.message).slice(0, 1000)}`]);
    process.exitCode = 1;
  }
}

const timer = setTimeout(() => { emit(['FAIL health audit exceeded 30-second deadline']); process.exit(1); }, 30000);
main().finally(() => clearTimeout(timer));
