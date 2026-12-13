// Opt-in only. Fresh SQLite, normal anonymous website queries, no publishing/deployment.
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const ROOT = path.resolve(__dirname, '../..');

function parseArgs(args) {
  if (args.length !== 3 || args[0] !== '--live' || args[1] !== '--out' || !path.isAbsolute(args[2])) {
    throw Error('Usage: node backend/scripts/verify-hnair-full.cjs --live --out <absolute new .local/hnair-full-* directory>');
  }
  const out = fs.realpathSync(args[2]);
  if (path.dirname(out) !== path.join(fs.realpathSync(ROOT), '.local') || !path.basename(out).startsWith('hnair-full-')) throw Error('Output must be an isolated hnair-full directory');
  if (fs.existsSync(path.join(out, 'flight.db')) || fs.existsSync(path.join(out, 'result.json'))) throw Error('Refusing to reuse an existing validation database/run');
  return out;
}

function progress(parent, children, initialAirports, dates) {
  const detail = typeof parent?.details === 'string' ? JSON.parse(parent.details) : {};
  const airports = detail.executionPlan?.airportList || initialAirports;
  const pairs = new Map(dates.flatMap(date => airports.map(origin => [JSON.stringify([origin, date]), { status: 'unqueried', count: 0, attempts: 0 }])));
  let invalid = 0;
  const seen = new Set();
  for (const child of children) {
    let data; try { data = JSON.parse(child.details); } catch { invalid++; continue; }
    const date = data.date ?? data.dateRange?.[0];
    for (const row of data.originResults || []) {
      const key = JSON.stringify([row.origin, date]);
      if (!pairs.has(key) || seen.has(key) || !['success', 'empty', 'failed', 'unqueried'].includes(row.status)) { invalid++; continue; }
      seen.add(key);
      pairs.set(key, row);
    }
  }
  const counts = { expected: pairs.size, success: 0, empty: 0, failed: 0, unqueried: 0, attempts: 0, flights: 0, invalid };
  for (const row of pairs.values()) { counts[row.status]++; counts.attempts += row.attempts || 0; counts.flights += row.count || 0; }
  const gaps = [...pairs].filter(([, row]) => row.status === 'failed').slice(0, 20).map(([key, row]) => {
    const [origin, date] = JSON.parse(key); return { origin, date, status: row.status, errorCode: row.errorCode || 'unknown' };
  });
  return { airports: airports.length, days: dates.length, counts, gaps, parentStatus: parent?.status || 'pending' };
}

function atomicJson(file, value) { fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2)); fs.renameSync(file + '.tmp', file); }

async function run(out) {
  const statusFile = path.join(out, 'status.json');
  const report = { mode: 'real anonymous JSON / new isolated SQLite / no DOM fallback or publication', status: 'waiting_for_upstream_window', out, preparedAt: new Date().toISOString() };
  atomicJson(statusFile, report); console.log(JSON.stringify(report));
  // A control file is written only after the other session has finished its source queries.
  const controlFile = path.join(out, 'start.json');
  const waitingDeadline = Date.now() + 45 * 60 * 1000;
  while (!fs.existsSync(controlFile)) {
    if (Date.now() >= waitingDeadline) throw Error('Upstream window was not cleared within 45 minutes; no source queries started');
    await delay(5000);
  }
  const control = JSON.parse(fs.readFileSync(controlFile, 'utf8'));
  if (control.upstreamWindowClear !== true || control.days !== 30 || !/^[a-f0-9]{40}$/.test(control.seedSha) || !/^[a-f0-9]{64}$/.test(control.seedHash)) throw Error('Invalid explicit start control');
  const seedFile = path.join(out, 'seed.db');
  if (fs.realpathSync(seedFile) !== seedFile || !fs.statSync(seedFile).isFile() || fs.statSync(seedFile).size > 512 * 1024 * 1024) throw Error('Invalid isolated seed snapshot');
  if (createHash('sha256').update(fs.readFileSync(seedFile)).digest('hex') !== control.seedHash) throw Error('Seed changed after approval');
  for (const suffix of ['-wal', '-shm', '-journal']) if (fs.existsSync(seedFile + suffix)) throw Error('Seed is not closed');

  // Do not allow caller dotenv, production databases, paid-model or Node injection settings.
  const allowed = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'NODE_PATH', 'PUPPETEER_EXECUTABLE_PATH'];
  const clean = Object.fromEntries(allowed.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  process.env = { ...clean, NODE_ENV: 'test', TZ: 'UTC', FLIGHT_IGNORE_ENV_FILE: 'true', CRAWLER_STRATEGY: 'json', CRAWLER_AUTO_CRAWL: 'false' };
  require('ts-node').register({ transpileOnly: true, project: path.join(ROOT, 'backend/tsconfig.json') });
  const sqlite = require('sqlite3');
  const { pathToFileURL } = require('node:url');
  const seed = new sqlite.Database(pathToFileURL(seedFile).href + '?immutable=1', sqlite.OPEN_READONLY | sqlite.OPEN_URI);
  const airports = await new Promise((resolve, reject) => seed.all('SELECT name,city,enableCrawl FROM airports WHERE enableCrawl=1 ORDER BY name', (error, rows) => seed.close(() => error ? reject(error) : resolve(rows))));
  if (!airports.length || airports.length > 256 || new Set(airports.map(row => row.name)).size !== airports.length || airports.some(row => typeof row.name !== 'string' || !row.name.trim() || typeof row.city !== 'string' || !row.city.trim())) throw Error('Invalid enabled airport seed');

  const { DataSource } = require('typeorm');
  const { CrawlerService } = require('../src/modules/crawler/crawler.service');
  const { FlightService } = require('../src/modules/flight/flight.service');
  const { Flight } = require('../src/modules/flight/entities/flight.entity');
  const { Airport } = require('../src/modules/flight/entities/airport.entity');
  const { QueryCache } = require('../src/modules/route/entities/query-cache.entity');
  const { CrawlerLog } = require('../src/modules/crawler/entities/crawler-log.entity');
  const puppeteer = require('puppeteer');
  const originalLaunch = puppeteer.launch.bind(puppeteer);
  const browsers = new Set();
  puppeteer.launch = async options => {
    const browser = await originalLaunch({ ...options, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH, env: process.env, timeout: 30000 });
    browsers.add(browser);
    const originalClose = browser.close.bind(browser);
    browser.close = async () => {
      let timer;
      try { await Promise.race([originalClose(), new Promise(resolve => { timer = setTimeout(() => { browser.process()?.kill('SIGTERM'); resolve(); }, 15000); })]); }
      finally { clearTimeout(timer); browsers.delete(browser); }
    };
    return browser;
  };
  const database = path.join(out, 'flight.db');
  const db = await new DataSource({ type: 'sqlite', database, entities: [Flight, Airport, QueryCache, CrawlerLog], synchronize: true, enableWAL: true, busyTimeout: 5000 }).initialize();
  await db.getRepository(Airport).save(airports.map(row => ({ name: row.name, city: row.city, enableCrawl: true })));
  const flightService = new FlightService(db.getRepository(Flight), db.getRepository(Airport), db.getRepository(QueryCache));
  const crawler = new CrawlerService(flightService, {}, {}, db.getRepository(CrawlerLog));
  crawler.logger = { log() {}, debug() {}, warn(message) { console.log(String(message).replace(/https?:\/\/\S+/g, '[URL]').slice(0, 300)); }, error() { console.error('Crawler error; see isolated task logs'); } };
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const dates = Array.from({ length: 30 }, (_, i) => new Date(Date.parse(today + 'T00:00:00Z') + (i + 1) * 86400000).toISOString().slice(0, 10));
  Object.assign(report, { status: 'running', startedAt: new Date().toISOString(), seedSha: control.seedSha, seedHash: control.seedHash, seedAirports: airports.length, initialPairs: airports.length * 30, startDate: dates[0], endDate: dates[29], database });
  atomicJson(path.join(out, 'manifest.json'), report);
  let polling = false;
  async function snapshot() {
    if (polling || !db.isInitialized) return;
    polling = true;
    try {
      const parent = await db.getRepository(CrawlerLog).findOne({ where: { taskType: 'refresh_flights', parentId: require('typeorm').IsNull() }, order: { id: 'DESC' } });
      const children = parent ? await db.getRepository(CrawlerLog).find({ where: { parentId: parent.id }, order: { id: 'ASC' } }) : [];
      Object.assign(report, { taskId: parent?.id, progress: progress(parent, children, airports.map(row => row.name), dates), updatedAt: new Date().toISOString() });
      atomicJson(statusFile, report); console.log(JSON.stringify({ status: report.status, taskId: report.taskId, ...report.progress }));
    } finally { polling = false; }
  }
  const ticker = setInterval(() => void snapshot().catch(() => console.error('Progress read failed; source work is unchanged')), 30000);
  let shuttingDown = false;
  const stop = () => { if (shuttingDown) return; shuttingDown = true; void crawler.forceStop().catch(() => {}); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  const watchdog = setTimeout(() => {
    for (const browser of browsers) browser.process()?.kill('SIGTERM');
    Object.assign(report, { status: 'failed', failure: 'overall_wall_clock_deadline', finishedAt: new Date().toISOString() });
    atomicJson(path.join(out, 'result.json'), report); atomicJson(statusFile, report); process.exit(1);
  }, 245 * 60 * 1000);
  try {
    const result = await crawler.initializeRefreshFlightsByDateRange({ startDate: dates[0], endDate: dates[29], async: false });
    await snapshot();
    report.serviceSuccess = result.success;
  } catch { report.failure = 'refresh_failed'; }
  finally {
    clearInterval(ticker);
    // Avoid racing the final read with a slow in-flight progress read.
    while (polling) await delay(20);
    await snapshot();
    for (const browser of [...browsers]) await browser.close().catch(() => {});
    puppeteer.launch = originalLaunch;
    await db.destroy();
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
  }
  const audit = spawnSync(process.execPath, [path.join(__dirname, 'check-crawl-coverage.cjs'), database, String(report.taskId), '--run-start', report.startedAt, '--closed'], { env: process.env, encoding: 'utf8', timeout: 60000 });
  report.audit = { exitCode: audit.status, stdout: audit.stdout?.slice(0, 16000), stderr: audit.stderr?.slice(0, 4000) };
  report.status = report.serviceSuccess === true && audit.status === 0 && !shuttingDown ? 'passed' : 'failed';
  report.finishedAt = new Date().toISOString();
  atomicJson(path.join(out, 'result.json'), report); atomicJson(statusFile, report);
  clearTimeout(watchdog);
  console.log(JSON.stringify({ status: report.status, result: path.join(out, 'result.json'), progress: report.progress, audit: report.audit }));
  return report.status === 'passed' ? 0 : 1;
}

module.exports = { parseArgs, progress };
if (require.main === module) {
  let out;
  Promise.resolve().then(() => { out = parseArgs(process.argv.slice(2)); return run(out); }).then(code => { process.exitCode = code; }, error => {
    const failure = String(error?.message || 'validation_failed').replace(/https?:\/\/\S+/g, '[URL]').slice(0, 300);
    if (out) atomicJson(path.join(out, 'result.json'), { status: 'failed', failure, finishedAt: new Date().toISOString() });
    console.error(failure); process.exitCode = 1;
  });
}
