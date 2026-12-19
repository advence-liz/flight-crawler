import { Repository } from 'typeorm';
import { Flight } from '../flight/entities/flight.entity';
import { Airport } from '../flight/entities/airport.entity';
import { FlightService } from '../flight/flight.service';
import { CrawlerLog, CrawlerTaskStatus, CrawlerTaskType } from './entities/crawler-log.entity';
import { DailyResult, OriginResult, summarizeCoverage } from './crawler-coverage';
import { NON_RETRYABLE_CRAWL_ERROR_CODES, extractCrawlErrorCode, isSafeStoredErrorCode, safeCrawlErrorCode, sanitizeDiagnostic } from './crawler-errors';

const DAY = 86400000;
const DEADLINE = 10 * 60 * 1000;
type CoverageReport = ReturnType<typeof summarizeCoverage>;
export interface CrawlRecoveryOptions {
  logRepository: Repository<CrawlerLog>;
  airportRepository: Repository<Airport>;
  flightRepository: Repository<Flight>;
  flightService: FlightService;
  parentId: number;
  githubRunId: string;
  runStart: string;
  query: (origin: string, date: string, signal: AbortSignal) => Promise<Partial<Flight>[]>;
  /** Must interrupt in-flight source work and await its resource cleanup. query must settle on abort. */
  stopSource?: () => Promise<void>;
  onRootCreated?: (taskId: number) => void | Promise<void>;
  signal?: AbortSignal;
  timeoutMs?: number;
}
const check: (condition: unknown, message: string) => asserts condition = (condition, message) => {
  if (!condition) throw new Error(message);
};
function object(text: string, label: string): Record<string, any> {
  check(typeof text === 'string' && Buffer.byteLength(text) <= 1024 * 1024, `${label}: missing/oversized JSON`);
  const parsed: unknown = JSON.parse(text);
  check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `${label}: expected object`);
  return parsed as Record<string, any>;
}
function names(value: unknown, label: string): string[] {
  check(Array.isArray(value) && value.length > 0 && value.length <= 2000, `${label}: missing/oversized list`);
  check(value.every(n => typeof n === 'string' && n.length > 0 && n.length <= 200 && n.trim() === n)
    && new Set(value).size === value.length, `${label}: invalid/duplicate names`);
  return value;
}
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(name => b.includes(name));
const millis = (date: Date, label: string) => {
  check(date instanceof Date && Number.isFinite(date.getTime()), `${label}: invalid timestamp`);
  return date.getTime();
};
async function enabled(options: CrawlRecoveryOptions) {
  const rows = await options.airportRepository.find({ take: 2001 });
  check(rows.length <= 2000 && rows.every(a => typeof a.enableCrawl === 'boolean'), 'Invalid airport seed');
  names(rows.map(a => a.name), 'airport seed');
  return names(rows.filter(a => a.enableCrawl).map(a => a.name), 'enabled airports');
}

/** Validate immutable donor evidence before creating any log or querying any source. */
async function validateDonor(options: CrawlRecoveryOptions, started: Date) {
  check(Number.isSafeInteger(options.parentId) && options.parentId > 0, 'Invalid donor parentId');
  check(typeof options.githubRunId === 'string' && /^[1-9]\d*$/.test(options.githubRunId)
    && Number.isSafeInteger(Number(options.githubRunId)), 'Invalid source GitHub run id');
  check(typeof options.runStart === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(options.runStart), 'Invalid run-start ISO');
  const runStart = Date.parse(options.runStart), now = started.getTime();
  check(Number.isFinite(runStart) && runStart <= now && now - runStart <= DAY, 'Future/stale run-start');
  check(options.timeoutMs === undefined || (Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 && options.timeoutMs <= DEADLINE), 'Invalid recovery timeout');
  check(!options.signal?.aborted, 'Recovery cancelled before start');
  const parent = await options.logRepository.findOneBy({ id: options.parentId });
  check(parent && parent.parentId === null && parent.taskType === CrawlerTaskType.REFRESH_FLIGHTS
    && parent.status === CrawlerTaskStatus.FAILED, 'Donor must be a failed refresh root');
  const details = object(parent.details, 'donor details');
  check(!Object.prototype.hasOwnProperty.call(details, 'recoverySource'), 'Donor must not itself be a recovery');
  const donorStart = millis(parent.startTime, 'donor start'), donorEnd = millis(parent.endTime, 'donor end');
  check(donorStart <= donorEnd && donorEnd < now && now - donorStart <= DAY, 'Donor is stale/future/not finished before recovery');
  const plan = details.executionPlan;
  check(plan && typeof plan === 'object' && !Array.isArray(plan), 'Missing executionPlan');
  const origins = names(plan.airportList, 'plan airports');
  check(sameSet(origins, await enabled(options)), 'Enabled airport set differs from donor plan');
  const dates = names(plan.dateRange, 'plan dates');
  check(dates.length <= 31 && origins.length * dates.length <= 50000, 'Oversized donor matrix');
  check(dates.every(date => /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(`${date}T00:00:00Z`))
    && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date), 'Invalid donor dates');
  const ordered = [...dates].sort();
  const today = new Date(runStart + 8 * 3600000).toISOString().slice(0, 10);
  check(ordered.every((date, i) => date > today && (!i || Date.parse(date) - Date.parse(ordered[i - 1]) === DAY)), 'Dates must be consecutive and after run Beijing today');
  const children = await options.logRepository.find({ where: { parentId: parent.id }, order: { id: 'ASC' }, take: 10001 });
  check(children.length > 0 && children.length <= 10000, 'Missing/oversized donor child logs');
  const results: DailyResult[] = [];
  const seen = new Set<string>();
  for (const child of children) {
    check(child.taskType === CrawlerTaskType.REFRESH_FLIGHTS_DAILY
      && [CrawlerTaskStatus.SUCCESS, CrawlerTaskStatus.FAILED].includes(child.status), 'Invalid donor child type/status');
    const cs = millis(child.startTime, 'child start'), ce = millis(child.endTime, 'child end');
    check(cs >= donorStart && cs <= ce && ce <= donorEnd, 'Child outside donor execution');
    const d = object(child.details, 'child details');
    const date = d.date ?? d.dateRange?.[0];
    check(dates.includes(date) && (!d.dateRange || (Array.isArray(d.dateRange) && d.dateRange.length === 1 && d.dateRange[0] === date)), 'Invalid child date');
    const declared = names(d.airports, 'child airports');
    check(declared.every(origin => origins.includes(origin)) && Array.isArray(d.originResults)
      && d.originResults.length === declared.length, 'Missing/invalid donor originResults');
    const local = new Set<string>();
    for (const row of d.originResults) {
      check(row && declared.includes(row.origin) && !local.has(row.origin), 'Duplicate/invalid child origin');
      local.add(row.origin);
      check(['success', 'empty', 'failed'].includes(row.status) && Number.isSafeInteger(row.count) && row.count >= 0
        && Number.isInteger(row.attempts) && row.attempts >= 1 && row.attempts <= 2
        && (row.status === 'success' ? row.count > 0 : row.count === 0), 'Unattempted/inconsistent donor pair');
      check(row.errorCode === undefined || isSafeStoredErrorCode(row.errorCode), 'Invalid donor errorCode');
      const key = JSON.stringify([row.origin, date]);
      check(!seen.has(key), 'Duplicate donor pair'); seen.add(key);
    }
    const success = d.originResults.every((r: OriginResult) => r.status !== 'failed');
    check(child.status === (success ? CrawlerTaskStatus.SUCCESS : CrawlerTaskStatus.FAILED), 'Donor child status conflicts with outcomes');
    results.push({ taskId: child.id, date, success, count: d.originResults.reduce((sum: number, row: OriginResult) => sum + row.count, 0), originResults: d.originResults });
  }
  const report = summarizeCoverage(origins, dates, results);
  check(report.invalid === 0 && report.unqueried === 0 && report.failed >= 1 && report.failed <= 32, 'Donor must have 1..32 failed pairs and no missing/invalid pairs');
  check(details.coverageComplete === false && details.coverageReport?.version === 1, 'Invalid donor coverage version/flag');
  const matchesReport = (stored: any, expected: ReturnType<typeof summarizeCoverage>) => {
    if (!stored || typeof stored !== 'object') return false;
    for (const key of ['version', 'expected', 'success', 'empty', 'failed', 'unqueried', 'invalid', 'complete'] as const) {
      if (stored[key] !== expected[key]) return false;
    }
    return JSON.stringify(stored.incompleteSample) === JSON.stringify(expected.incompleteSample);
  };
  if (!matchesReport(details.coverageReport, report)) {
    // Legacy 12-18 shape: a task-level exception day was summarized without originResults (all pairs counted
    // unqueried) while the child log itself persisted complete outcomes. Accept only when the stored report is
    // exactly reconstructable by collapsing one or more failed child days (or from validated taskResults).
    const stored = details.coverageReport;
    const ds = report.success - stored.success, de = report.empty - stored.empty, df = report.failed - stored.failed;
    let legacyAccepted = false;
    if (ds >= 0 && de >= 0 && df >= 0 && stored.unqueried === ds + de + df
      && stored.expected === report.expected && stored.invalid === 0 && stored.complete === false) {
      const failedChildren = results.filter(result => result.originResults!.some(row => row.status === 'failed'))
        .map(result => {
          const rows = result.originResults!;
          return {
            result,
            s: rows.filter(row => row.status === 'success').length,
            e: rows.filter(row => row.status === 'empty').length,
            f: rows.filter(row => row.status === 'failed').length,
          };
        });
      const suffix = failedChildren.map(() => ({ s: 0, e: 0, f: 0 }));
      for (let i = failedChildren.length - 1; i >= 0; i--) {
        suffix[i] = { s: failedChildren[i].s, e: failedChildren[i].e, f: failedChildren[i].f };
        if (i + 1 < failedChildren.length) {
          suffix[i].s += suffix[i + 1].s; suffix[i].e += suffix[i + 1].e; suffix[i].f += suffix[i + 1].f;
        }
      }
      const picked = new Set<DailyResult>();
      let visited = 0;
      const search = (index: number, rs: number, re: number, rf: number): boolean => {
        if (rs > ds || re > de || rf > df || ++visited > 500000) return false;
        if (index === failedChildren.length) {
          if (rs !== ds || re !== de || rf !== df) return false;
          const legacyResults = results.map(result => picked.has(result)
            ? { ...result, originResults: undefined } : result);
          const legacyReport = summarizeCoverage(origins, dates, legacyResults);
          return matchesReport(stored, legacyReport);
        }
        if (rs + suffix[index].s < ds || re + suffix[index].e < de || rf + suffix[index].f < df) return false;
        if (search(index + 1, rs, re, rf)) return true;
        const candidate = failedChildren[index];
        picked.add(candidate.result);
        const found = search(index + 1, rs + candidate.s, re + candidate.e, rf + candidate.f);
        picked.delete(candidate.result);
        return found;
      };
      if ((ds || de || df) && search(0, 0, 0, 0)) legacyAccepted = true;
    }
    if (!legacyAccepted) {
      const taskResults = details.taskResults;
      check(Array.isArray(taskResults) && taskResults.length > 0 && taskResults.length <= 10000,
        'Donor coverage report mismatch');
      const authoritative = new Map<string, OriginResult>();
      for (const result of results) for (const row of result.originResults!) {
        authoritative.set(JSON.stringify([row.origin, result.date]), row);
      }
      for (const task of taskResults) {
        check(task && typeof task === 'object' && typeof task.date === 'string' && dates.includes(task.date),
          'Invalid legacy donor taskResult');
        if (Object.prototype.hasOwnProperty.call(task, 'originResults')) {
          check(Array.isArray(task.originResults) && task.originResults.length > 0 && task.originResults.length <= origins.length,
            'Invalid legacy donor taskResults');
          const local = new Set<string>();
          for (const row of task.originResults) {
            check(row && typeof row === 'object' && origins.includes(row.origin) && !local.has(row.origin),
              'Invalid legacy donor taskResult origin');
            local.add(row.origin);
            const expected = authoritative.get(JSON.stringify([row.origin, task.date]));
            check(expected && expected.status === row.status && expected.count === row.count && expected.attempts === row.attempts,
              'Legacy donor taskResult disagrees with child evidence');
          }
        } else {
          check(task.success === false && task.count === 0 && task.fullySucceeded !== true,
            'Invalid legacy collapsed donor taskResult');
          check(results.some(result => result.date === task.date && result.originResults!.some(row => row.status === 'failed')),
            'Legacy collapsed taskResult lacks failed child evidence');
        }
      }
      const legacyReport = summarizeCoverage(origins, dates, taskResults as DailyResult[]);
      check(legacyReport.invalid === 0, 'Legacy donor coverage report contains invalid pairs');
      check(matchesReport(stored, legacyReport), 'Donor coverage report mismatch');
    }
  }
  // Independently prove stored reused rows; failure rows are deliberately not inspected or deleted.
  const stored = await options.flightRepository.manager.query(`SELECT origin, substr(departureTime,1,10) AS date, count(*) AS count,
    min(julianday(crawledAt)) AS oldest, max(julianday(crawledAt)) AS newest,
    sum(CASE WHEN julianday(crawledAt) IS NULL OR julianday(departureTime) IS NULL THEN 1 ELSE 0 END) AS invalid
    FROM flights WHERE substr(departureTime,1,10) BETWEEN ? AND ? GROUP BY origin, substr(departureTime,1,10) LIMIT 50001`, [ordered[0], ordered[ordered.length - 1]]) as Array<{ origin: string; date: string; count: number; oldest: number; newest: number; invalid: number }>;
  check(stored.length <= 50000, 'Oversized stored matrix');
  const byPair = new Map(stored.map(row => [JSON.stringify([row.origin, row.date]), row]));
  for (const result of results) for (const row of result.originResults!) {
    const evidence = byPair.get(JSON.stringify([row.origin, result.date]));
    if (row.status === 'empty') check(!evidence?.count, 'Donor empty pair has stored rows');
    if (row.status === 'success') check(evidence && evidence.count === row.count && !evidence.invalid
      && evidence.oldest >= donorStart / DAY + 2440587.5 - 1e-8
      && evidence.newest <= now / DAY + 2440587.5 + 1e-8, 'Donor success has missing/stale/invalid stored rows');
  }
  return { parent, plan, origins, dates, results };
}

/** Reuse only validated donor outcomes. New children record this phase's real attempts, never imported history. */
export async function recoverCrawlCoverage(options: CrawlRecoveryOptions): Promise<{ taskId: number; success: boolean; coverageReport: CoverageReport; error?: string }> {
  const started = new Date();
  const donor = await validateDonor(options, started);
  const controller = new AbortController();
  let stopWork: Promise<void> | undefined;
  let failure: string | undefined;
  const stop = () => {
    controller.abort();
    stopWork ??= Promise.resolve().then(() => options.stopSource?.()).then(() => undefined);
    // Keep asynchronous stop rejection observed until the final cleanup await.
    void stopWork.catch(() => {});
  };
  const timer = setTimeout(stop, options.timeoutMs ?? DEADLINE);
  const abort = () => stop();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) stop();
  const repairs: DailyResult[] = donor.dates.flatMap(date => {
    const originResults = donor.results.filter(r => r.date === date).flatMap(r => r.originResults!).filter(r => r.status === 'failed')
      .map(r => ({ origin: r.origin, status: 'unqueried' as const, count: 0, attempts: 0 } as OriginResult));
    return originResults.length ? [{ taskId: 0, date, success: false, count: 0, originResults }] : [];
  });
  const rootDetails = (coverageReport: CoverageReport) => ({ executionPlan: donor.plan, coverageComplete: coverageReport.complete, coverageReport,
    recoverySource: { parentId: donor.parent.id, githubRunId: options.githubRunId } });
  const combined = () => {
    const reused = donor.results.map(r => ({ ...r, originResults: r.originResults!.filter(row => row.status !== 'failed') }));
    return summarizeCoverage(donor.origins, donor.dates, [...reused, ...repairs]);
  };
  let root: CrawlerLog | undefined;
  const childDetails = (r: DailyResult) => JSON.stringify({ date: r.date, airports: r.originResults!.map(row => row.origin), originResults: r.originResults });
  try {
    check(!controller.signal.aborted, 'Recovery cancelled before root creation');
    root = await options.logRepository.save({ taskType: CrawlerTaskType.REFRESH_FLIGHTS, status: CrawlerTaskStatus.RUNNING, parentId: null,
      startTime: started, days: donor.dates.length, airportCount: donor.origins.length, flightCount: 0, details: JSON.stringify(rootDetails(combined())) });
    await options.onRootCreated?.(root.id);
    for (const repair of repairs) {
      const child = await options.logRepository.save({ taskType: CrawlerTaskType.REFRESH_FLIGHTS_DAILY, status: CrawlerTaskStatus.RUNNING,
        parentId: root.id, startTime: new Date(), days: 1, airportCount: repair.originResults!.length, flightCount: 0, details: childDetails(repair) });
      repair.taskId = child.id;
    }
    const pairs = repairs.flatMap(repair => repair.originResults!.map(row => ({ repair, row })));
    let next = 0;
    const assertAirports = async () => check(sameSet(donor.origins, await enabled(options)), 'Enabled airport set changed during recovery');
    const worker = async () => {
      while (!controller.signal.aborted && next < pairs.length) {
        const { repair, row } = pairs[next++];
        for (let attempt = 1; attempt <= 2 && !controller.signal.aborted; attempt++) {
          try {
            await assertAirports();
            if (controller.signal.aborted) break;
            row.attempts = attempt;
            const flights = await options.query(row.origin, repair.date, controller.signal);
            check(!controller.signal.aborted, 'Recovery cancelled during query');
            await assertAirports();
            if (!Array.isArray(flights) || flights.some(flight => !(flight.crawledAt instanceof Date)
              || !Number.isFinite(flight.crawledAt.getTime()) || flight.crawledAt < started || flight.crawledAt.getTime() > Date.now())) {
              throw Object.assign(new Error('Repair source returned missing/stale/future freshness evidence'), { code: 'CRAWL_VALIDATION_FAILURE' });
            }
            check(!controller.signal.aborted, 'Recovery cancelled before replacement');
            // The existing service serializes SQLite transactions and rolls back replacement failure.
            const { saved } = await options.flightService.replaceFlightsByOriginAndDate(row.origin, repair.date, flights);
            row.count = saved; row.status = flights.length ? 'success' : 'empty';
            delete row.errorCode;
            await assertAirports();
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Repair failed';
            if (message.includes('airport set') || message.includes('airport seed') || message.includes('enabled airports')) { failure = 'Enabled airport set changed during recovery'; stop(); }
            if (row.status !== 'success' && row.status !== 'empty') {
              row.status = row.attempts ? 'failed' : 'unqueried'; row.count = 0;
              if (row.status === 'failed') row.errorCode = safeCrawlErrorCode(error, 'repair_failed');
            }
            const code = extractCrawlErrorCode(error, '');
            const rawCode = (error as { code?: unknown })?.code;
            const internalCode = code || (typeof rawCode === 'string' ? rawCode : '');
            if (internalCode === 'CRAWL_VALIDATION_FAILURE' || internalCode.startsWith('SQLITE_CONSTRAINT')) break;
            if (code && NON_RETRYABLE_CRAWL_ERROR_CODES.has(code)) break;
          }
          // Persist only snapshots of real repair attempts; never touch the donor logs.
          await options.logRepository.update(repair.taskId, { details: childDetails(repair) });
          if (row.status === 'success' || row.status === 'empty') break;
        }
      }
    };
    const workers = await Promise.allSettled(Array.from({ length: Math.min(3, pairs.length) }, worker));
    const rejected = workers.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (rejected) throw rejected.reason;
    await assertAirports();
  } catch (error) {
    failure = failure ?? sanitizeDiagnostic(error instanceof Error ? error.message : 'Recovery failed', 300);
    stop();
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    // No connection may be released until all workers and source/browser shutdown have settled.
    stopWork ??= Promise.resolve().then(() => options.stopSource?.()).then(() => undefined);
    try { await stopWork; } catch { failure = failure ?? 'Source cleanup failed'; }
    if (root) {
      try { await options.flightService.clearQueryCache(); }
      catch { failure = failure ?? 'Planning cache cleanup failed'; }
    }
  }
  check(root, failure ?? 'Recovery root was not created');
  const report = combined();
  if (failure || controller.signal.aborted) report.complete = false;
  const ended = new Date();
  for (const repair of repairs) {
    if (!repair.taskId) continue;
    repair.success = !failure && !controller.signal.aborted && repair.originResults!.every(r => r.status === 'success' || r.status === 'empty');
    repair.count = repair.originResults!.reduce((sum, row) => sum + row.count, 0);
    await options.logRepository.update(repair.taskId, { status: repair.success ? CrawlerTaskStatus.SUCCESS : CrawlerTaskStatus.FAILED,
      endTime: ended, flightCount: repair.count, details: childDetails(repair), errorMessage: repair.success ? '' : 'Repair failed or cancelled; original rows retained for failed queries' });
  }
  const error = report.complete ? undefined : sanitizeDiagnostic(failure
    ?? `Recovery incomplete: failed=${report.failed} unqueried=${report.unqueried} invalid=${report.invalid}; do not publish`, 300);
  await options.logRepository.update(root.id, { status: report.complete ? CrawlerTaskStatus.SUCCESS : CrawlerTaskStatus.FAILED,
    endTime: ended, duration: Math.floor((ended.getTime() - started.getTime()) / 1000), flightCount: donor.results.reduce((sum, r) => sum + r.originResults!.filter(row => row.status !== 'failed').reduce((n, row) => n + row.count, 0), 0) + repairs.reduce((sum, r) => sum + r.count, 0),
    details: JSON.stringify(rootDetails(report)), errorMessage: report.complete ? '' : (error ?? 'Recovery failed; do not publish') });
  return { taskId: root.id, success: report.complete, coverageReport: report, ...(error ? { error } : {}) };
}
