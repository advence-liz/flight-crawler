// Usage: node backend/scripts/recover-crawl-coverage.cjs <db> --source-run <id> --run-start <ISO>
// Optional: --source-parent <id>, --output-name task_id|recovery_task_id. Imports of dist/native dependencies are runtime-only.
process.env.TZ = 'UTC';
const { appendFileSync, statSync, existsSync } = require('node:fs');
const { resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const DEADLINE = 10 * 60 * 1000;
function check(condition, message) { if (!condition) throw Error(message); }
function sanitizeFailure(value, maxLength = 300) {
  const raw = value instanceof Error ? value.message : typeof value === 'string' ? value : String(value ?? '');
  let text = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, '[redacted]')
    .replace(/\b(?:set-cookie|cookie|authorization|token|secret|password|api[_-]?key)\b\s*[:=]?\s*[^\s,;]+/gi, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) text = 'Crawl recovery failed validation or execution; do not publish';
  if (text.length > maxLength) text = `${text.slice(0, Math.max(0, maxLength - 12))}...[truncated]`;
  return text;
}
function parseArgs(args) {
  const file = args[0];
  check(file && !file.startsWith('--'), 'Expected database path');
  const options = {};
  for (let i = 1; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    check(['--source-run', '--source-parent', '--run-start', '--output-name'].includes(flag) && value && !value.startsWith('--') && !Object.hasOwn(options, flag), 'Invalid/duplicate argument');
    options[flag] = value;
  }
  const sourceRun = options['--source-run'];
  check(/^[1-9]\d*$/.test(sourceRun || '') && Number.isSafeInteger(Number(sourceRun)), 'Expected positive numeric source-run');
  const sourceParentArg = options['--source-parent'];
  check(sourceParentArg === undefined || (/^[1-9]\d*$/.test(sourceParentArg) && Number.isSafeInteger(Number(sourceParentArg))), 'Expected positive numeric source-parent');
  const sourceParent = sourceParentArg === undefined ? undefined : Number(sourceParentArg);
  const runStart = options['--run-start'];
  check(typeof runStart === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(runStart) && Number.isFinite(Date.parse(runStart)), 'Expected UTC ISO run-start');
  const outputName = options['--output-name'] ?? 'task_id';
  check(['task_id', 'recovery_task_id'].includes(outputName), 'Invalid output-name');
  return { file: resolve(file), sourceRun, sourceParent, runStart, outputName };
}

/** A single lazy browser, no application bootstrap/auth/PG/models. Abort closes its pages/process. */
function makeSource(CrawlerService) {
  const crawler = Object.create(CrawlerService.prototype);
  Object.assign(crawler, { waitScale: 1, stopRequested: false, browser: null, activeJsonQueries: new Set(),
    screenshotDir: resolve(__dirname, '../.local/recovery-unused-screenshots'),
    logger: { log() {}, warn() {}, error() {}, debug() {} } });
  let launching, browser, stopped = false, stopping;
  let currentSignal;
  crawler.pause = async ms => {
    check(!stopped && !currentSignal?.aborted, 'Recovery source stopped');
    await delay(Math.max(100, Math.round(ms)), undefined, { signal: currentSignal });
  };
  async function getBrowser(signal) {
    check(!stopped && !signal.aborted, 'Recovery source stopped');
    launching ??= Promise.resolve().then(() => {
      check(!stopped && !signal.aborted, 'Recovery source stopped');
      const puppeteer = require('puppeteer');
      return puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'], timeout: 30000, protocolTimeout: 180000 });
    }).then(value => { browser = value; return value; });
    const value = await launching;
    check(!stopped && !signal.aborted, 'Recovery source stopped');
    return value;
  }
  const stop = () => stopping ??= (async () => {
    stopped = true; crawler.stopRequested = true;
    for (const controller of crawler.activeJsonQueries) controller.abort();
    if (launching) { try { await launching; } catch { /* Failed launch has no browser. */ } }
    if (!browser) return;
    if (typeof crawler.closeJsonSessionsForBrowser === 'function') {
      try { await crawler.closeJsonSessionsForBrowser(browser); } catch { /* browser close below still runs */ }
    }
    const child = browser.process();
    // Kill a stuck Chromium, but still await close and source workers; never abandon a raced promise.
    const kill = setTimeout(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); }, 5000);
    try { await browser.close(); }
    catch { if (child && child.exitCode === null) child.kill('SIGKILL'); }
    finally { clearTimeout(kill); }
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise(res => { child.once('exit', res); child.kill('SIGKILL'); });
    }
  })();
  const query = async (origin, date, signal) => {
    currentSignal = signal; // All bounded workers receive the helper's same stop signal.
    const value = await getBrowser(signal);
    return crawler.crawlSinglePageWithBrowser(value, origin, date);
  };
  return { query, stop };
}
async function selectDonor(logRepository, sourceParent) {
  if (sourceParent !== undefined) return logRepository.findOneBy({ id: sourceParent });
  const candidates = await logRepository.createQueryBuilder('log').where('log.parentId IS NULL')
    .andWhere('log.taskType = :type', { type: 'refresh_flights' }).andWhere('log.status = :status', { status: 'failed' })
    .orderBy('log.id', 'DESC').take(10001).getMany();
  check(candidates.length <= 10000, 'Too many donor roots');
  // Never skip a newer failed recovery or malformed donor to retry an older original root.
  // The helper must reject that newest donor, preserving the one-phase limit.
  return candidates[0];
}
async function main(args = process.argv.slice(2)) {
  const cliStarted = Date.now();
  const options = parseArgs(args);
  const stat = statSync(options.file);
  check(stat.isFile() && stat.size > 0 && stat.size <= 512 * 1024 * 1024, 'Missing/empty/oversized database');
  for (const suffix of ['-wal', '-shm', '-journal']) check(!existsSync(options.file + suffix), 'Expected downloaded closed database without sidecars');
  require('reflect-metadata');
  const { DataSource } = require('typeorm');
  const { Logger } = require('@nestjs/common');
  Logger.overrideLogger(false); // Only the final sanitized JSON belongs on stdout.
  const { Flight } = require('../dist/modules/flight/entities/flight.entity');
  const { Airport } = require('../dist/modules/flight/entities/airport.entity');
  const { QueryCache } = require('../dist/modules/route/entities/query-cache.entity');
  const { CrawlerLog } = require('../dist/modules/crawler/entities/crawler-log.entity');
  const { FlightService } = require('../dist/modules/flight/flight.service');
  const { CrawlerService } = require('../dist/modules/crawler/crawler.service');
  const { recoverCrawlCoverage } = require('../dist/modules/crawler/crawler-recovery');
  let db, source;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, DEADLINE);
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  try {
    db = await new DataSource({ type: 'sqlite', database: options.file, entities: [Flight, Airport, QueryCache, CrawlerLog], synchronize: false }).initialize();
    const logRepository = db.getRepository(CrawlerLog);
    const donor = await selectDonor(logRepository, options.sourceParent);
    check(donor, 'No requested failed refresh root');
    source = makeSource(CrawlerService);
    const result = await recoverCrawlCoverage({ logRepository, airportRepository: db.getRepository(Airport), flightRepository: db.getRepository(Flight),
      flightService: new FlightService(db.getRepository(Flight), db.getRepository(Airport), db.getRepository(QueryCache)),
      parentId: donor.id, githubRunId: options.sourceRun, runStart: options.runStart, query: source.query, stopSource: source.stop,
      signal: controller.signal, timeoutMs: Math.max(1, DEADLINE - (Date.now() - cliStarted)),
      onRootCreated: taskId => {
        if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${options.outputName}=${taskId}\n`);
      } });
    process.exitCode = result.success ? 0 : 1;
    return result;
  } finally {
    clearTimeout(timer); process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort);
    try { if (source) await source.stop(); }
    finally { if (db?.isInitialized) await db.destroy(); }
  }
}
if (require.main === module) {
  main().then(result => {
    const output = result && result.success === false && !result.error
      ? { ...result, error: 'Recovery incomplete; do not publish' }
      : result;
    console.log(JSON.stringify(output));
    if (output && output.success === false) process.exitCode = 1;
  }).catch(error => {
    // SQL/source errors may contain URLs, credentials or raw source content; always sanitize/truncate.
    console.log(JSON.stringify({ success: false, error: sanitizeFailure(error) }));
    process.exitCode = 1;
  });
}
module.exports = { parseArgs, main, makeSource, selectDonor, sanitizeFailure };
