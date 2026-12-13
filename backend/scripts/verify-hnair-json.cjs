// Explicitly opt-in, bounded real-upstream validation. Never uses a project/production DB.
const domOnly = process.argv.length === 4 && process.argv[2] === '--dom-only';
if (!domOnly && (process.argv.length !== 3 || process.argv[2] !== '--live')) {
  console.error('Usage: node backend/scripts/verify-hnair-json.cjs --live (8 JSON + at most 2 DOM queries, temporary SQLite only); --dom-only <prior-result.json> compares without repeating JSON queries');
  process.exit(2);
}
const { resolve, join } = require('node:path');
const { mkdtempSync, writeFileSync, readFileSync, copyFileSync, realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');
const assert = require('node:assert/strict');
require('ts-node').register({ transpileOnly: true, project: resolve(__dirname, '../tsconfig.json') });
const { DataSource } = require('typeorm');
const puppeteer = require('puppeteer');
const { safeEnv, browserPath } = require('../../scripts/project.cjs');
const { CrawlerService } = require('../src/modules/crawler/crawler.service');
const { FlightService } = require('../src/modules/flight/flight.service');
const { Flight } = require('../src/modules/flight/entities/flight.entity');
const { Airport } = require('../src/modules/flight/entities/airport.entity');
const { QueryCache } = require('../src/modules/route/entities/query-cache.entity');
const { JsonQueryGate } = require('../src/modules/crawler/json-query-gate');

const directory = mkdtempSync(join(tmpdir(), 'hnair-json-isolated-'));
const report = { startedAt: new Date().toISOString(), directory, database: join(directory, 'flight.db'),
  mode: 'anonymous browser, real upstream, isolated SQLite; no deployment', json: [], dom: [], passed: false };
let browser, db, crawler;
const key = row => JSON.stringify([row.flightNo, row.origin, row.destination, row.departureTime.toISOString(), row.arrivalTime.toISOString(), row.cardType]);
const safeCode = error => /^schedule_[a-z_]+$/.test(error?.message || '') ? error.message : 'validation_failed';
const hardDeadline = setTimeout(() => {
  report.failure = 'overall_deadline';
  writeFileSync(join(directory, 'result.json'), JSON.stringify(report, null, 2));
  browser?.process()?.kill('SIGTERM');
  console.error(JSON.stringify({ report: join(directory, 'result.json'), failure: report.failure }));
  process.exit(1);
}, 300000);
async function stored(origin, date) {
  return (await db.getRepository(Flight).find()).filter(row => row.origin === origin && row.departureTime.toISOString().slice(0, 10) === date).map(key).sort();
}
(async () => {
  if (domOnly) {
    const priorPath = realpathSync(process.argv[3]);
    assert(priorPath.startsWith(join(realpathSync(tmpdir()), 'hnair-json-isolated-')));
    const prior = JSON.parse(readFileSync(priorPath, 'utf8'));
    const priorDatabase = realpathSync(prior.database);
    assert(priorDatabase === join(realpathSync(prior.directory), 'flight.db'));
    assert(priorDatabase.startsWith(join(realpathSync(tmpdir()), 'hnair-json-isolated-')));
    copyFileSync(priorDatabase, report.database);
    report.json = prior.json;
    report.previousReport = priorPath;
  }
  db = await new DataSource({ type: 'sqlite', database: report.database, synchronize: true, enableWAL: true,
    entities: [Flight, Airport, QueryCache] }).initialize();
  const flights = new FlightService(db.getRepository(Flight), db.getRepository(Airport), db.getRepository(QueryCache));
  browser = await puppeteer.launch({ executablePath: browserPath(), headless: true, env: safeEnv(), timeout: 30000 });
  crawler = Object.assign(Object.create(CrawlerService.prototype), {
    browser, flightService: flights, activeJsonQueries: new Set(), jsonQueryGate: new JsonQueryGate(), stopRequested: false,
    logger: { log() {}, warn() {}, error() {}, debug() {} }, waitScale: 1, screenshotDir: join(directory, 'screenshots'),
  });
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const specs = [];
  for (const origin of ['北京首都', '深圳']) for (const offset of [1, 7]) {
    const date = new Date(`${today}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + offset);
    specs.push({ origin, date: date.toISOString().slice(0, 10), cards: origin === '北京首都' ? ['666权益卡航班'] : ['666权益卡航班', '2666权益卡航班'] });
  }
  const first = new Map();
  if (domOnly) for (const spec of specs) first.set(`${spec.origin}@${spec.date}`, await stored(spec.origin, spec.date));
  for (let round = 1; !domOnly && round <= 2; round++) for (const spec of specs) {
    if (crawler.stopRequested) throw new Error('schedule_batch_rejected');
    const started = Date.now();
    const rows = await crawler.crawlJsonFlightsByDate(spec.origin, spec.date, spec.cards);
    const saved = await flights.replaceFlightsByOriginAndDate(spec.origin, spec.date, rows);
    const keys = await stored(spec.origin, spec.date);
    assert.equal(saved.saved, rows.length);
    const id = `${spec.origin}@${spec.date}`;
    if (round === 1) first.set(id, keys);
    const matchesFirstRound = round === 1 || JSON.stringify(first.get(id)) === JSON.stringify(keys);
    const outcome = { round, ...spec, rows: rows.length, stored: saved.saved, elapsedMs: Date.now() - started, matchesFirstRound };
    report.json.push(outcome); console.log(JSON.stringify(outcome));
  }
  // Two separate normal DOM queries, never an automatic fallback following a refusal.
  for (const spec of specs.filter(row => row.date === specs[0].date)) {
    if (crawler.stopRequested) throw new Error('schedule_batch_rejected');
    const started = Date.now();
    const rows = await crawler.crawlDomFlightsByDate(spec.origin, spec.date, spec.cards);
    await flights.replaceFlightsByOriginAndDate(spec.origin, spec.date, rows, { deduplicate: true });
    const keys = await stored(spec.origin, spec.date);
    const jsonKeys = first.get(`${spec.origin}@${spec.date}`);
    const missingFromDom = jsonKeys.filter(value => !keys.includes(value));
    const extraInDom = keys.filter(value => !jsonKeys.includes(value));
    const outcome = { ...spec, rows: rows.length, elapsedMs: Date.now() - started,
      exactMatch: !missingFromDom.length && !extraInDom.length, missingFromDom: missingFromDom.length, extraInDom: extraInDom.length };
    report.dom.push(outcome); console.log(JSON.stringify(outcome));
  }
  report.passed = report.json.length === 8 && report.json.every(row => row.matchesFirstRound) && report.dom.length === 2 && report.dom.every(row => row.exactMatch);
  if (!report.passed) process.exitCode = 1;
})().catch(error => {
  report.failure = safeCode(error);
  report.failureType = error?.name;
  report.failureDetail = String(error?.message || '').replace(/https?:\/\/\S+/g, '[redacted URL]').slice(0, 240);
  process.exitCode = 1;
}).finally(async () => {
  for (const controller of crawler?.activeJsonQueries || []) controller.abort();
  if (browser) await browser.close().catch(() => {});
  if (db?.isInitialized) await db.destroy();
  clearTimeout(hardDeadline);
  report.finishedAt = new Date().toISOString();
  writeFileSync(join(directory, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, failure: report.failure, failureType: report.failureType, failureDetail: report.failureDetail, report: join(directory, 'result.json'), database: report.database }));
});
