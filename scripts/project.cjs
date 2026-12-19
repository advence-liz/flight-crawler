const { spawn, spawnSync } = require('node:child_process');
const { existsSync, readFileSync, mkdirSync, copyFileSync, openSync, closeSync, rmSync } = require('node:fs');
const { resolve, dirname, isAbsolute, relative, sep } = require('node:path');
const { createRequire } = require('node:module');
const { createServer } = require('node:net');
const { randomBytes } = require('node:crypto');
const { parseArgs } = require('node:util');
const root = resolve(__dirname, '..');
const backend = createRequire(resolve(root, 'backend/package.json'));
const local = resolve(root, '.local');
const skillNames = ['dev', 'test', 'ai-dev', 'ops', 'release', 'db', 'data', 'ai-logs']
  .map(name => `flight-crawler-${name}`).concat('project-self-maintenance');
const children = new Set();
const cleanups = new Set();

function assertRuntime(version = process.versions.node) {
  if (Number(version.split('.')[0]) !== 24) throw new Error('Use Node.js 24 (nvm install && nvm use)');
}
function safeEnv(source = process.env) {
  return Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SYSTEMROOT']
    .filter(key => source[key] !== undefined).map(key => [key, source[key]]));
}
function parsePorts(args) {
  const { values } = parseArgs({ args, options: { 'backend-port': { type: 'string', default: '3000' },
    'frontend-port': { type: 'string', default: '8899' }, temporary: { type: 'boolean', default: false } } });
  const ports = ['backend-port', 'frontend-port'].map(key => /^\d+$/.test(values[key]) ? Number(values[key]) : NaN);
  if (ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535) || ports[0] === ports[1]) throw new Error('Use distinct ports between 1 and 65535');
  return { backend: ports[0], frontend: ports[1], temporary: values.temporary };
}
function run(command, args, { env = safeEnv(), cwd = root, timeout = 180000, capture = false } = {}) {
  return new Promise((resolveRun, reject) => {
    const processChild = spawn(command, args, { cwd, env, detached: true, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
    children.add(processChild);
    let output = '';
    if (capture) {
      processChild.stdout.on('data', chunk => { output += chunk; });
      processChild.stderr.resume();
    }
    const timer = setTimeout(() => { void stop(processChild); }, timeout);
    const finish = () => { clearTimeout(timer); children.delete(processChild); };
    processChild.once('error', error => { finish(); reject(new Error(`${command.split(sep).at(-1)} failed (${error.code})`)); });
    processChild.once('close', async (code, signal) => {
      finish();
      if (code !== 0) { await stop(processChild); reject(new Error(`${command.split(sep).at(-1)} failed (${code ?? signal})`)); }
      else resolveRun(output.trim());
    });
  });
}
function npm(args, options) { return run('npm', args, options); }
function parseInstruction(text, kind) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) throw new Error('Missing instruction metadata');
  const { load, JSON_SCHEMA } = backend('js-yaml');
  let metadata;
  try { metadata = load(match[1], { schema: JSON_SCHEMA }); }
  catch { throw new Error('Invalid YAML metadata'); }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Expected metadata mapping');
  const nonempty = value => typeof value === 'string' && value.trim().length > 0;
  if (kind === 'rule') {
    if (Object.keys(metadata).some(key => key !== 'paths')) throw new Error('Rule metadata contains ignored fields; move guidance into the body');
    const paths = metadata.paths;
    if (!(nonempty(paths) || (Array.isArray(paths) && paths.length > 0 && paths.every(nonempty)))) throw new Error('Invalid rule paths');
  } else if (!nonempty(metadata.name) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(metadata.name)
    || !nonempty(metadata.description) || metadata.status === 'stub') throw new Error('Invalid skill metadata');
  if (!match[2].trim()) throw new Error('Missing instruction body');
  return { metadata, body: match[2] };
}
function checkKnowledge(directory) {
  const errors = [];
  const required = ['README.md', 'CLAUDE.md', 'docs/QUICK_START.md', 'docs/DEPLOYMENT.md',
    '.claude/rules/route-domain.md', '.claude/rules/flight-data.md',
    ...skillNames.map(name => `.claude/skills/${name}/SKILL.md`)];
  for (const file of required) {
    const path = resolve(directory, file);
    if (!existsSync(path)) { errors.push(`Missing ${file}`); continue; }
    const text = readFileSync(path, 'utf8');
    if (/\/Users\/|\/home\/devtest|~\/\.claude|\/tmp\/flight-/.test(text)) errors.push(`Machine-specific dependency in ${file}`);
    if (file.includes('/rules/') || file.includes('/skills/')) {
      try {
        const { metadata } = parseInstruction(text, file.includes('/rules/') ? 'rule' : 'skill');
        if (file.includes('/skills/') && metadata.name !== file.split('/').at(-2)) errors.push(`Skill name differs from its directory in ${file}`);
      } catch (error) { errors.push(`${file}: ${error.message}`); }
    }
    for (const [, target] of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      if (/^(https?:|#)/.test(target)) continue;
      const destination = resolve(dirname(path), decodeURIComponent(target.split('#')[0]));
      if (relative(directory, destination).startsWith('..') || !existsSync(destination)) errors.push(`Broken local link in ${file}: ${target}`);
    }
  }
  if (readFileSync(resolve(directory, 'CLAUDE.md'), 'utf8').split('\n').length > 200) errors.push('CLAUDE.md exceeds 200 lines');
  return errors;
}
const browserKinds = {
  chrome: { browser: 'CHROME', revision: 'chrome' },
  'headless-shell': { browser: 'CHROMEHEADLESSSHELL', revision: 'chrome-headless-shell' },
};
function browserConfig(env = process.env) {
  const kind = env.FLIGHT_TEST_BROWSER?.trim() || 'chrome';
  if (!Object.hasOwn(browserKinds, kind)) throw new Error('FLIGHT_TEST_BROWSER must be chrome or headless-shell');
  const override = env.PUPPETEER_EXECUTABLE_PATH;
  if (override && !isAbsolute(override)) throw new Error('PUPPETEER_EXECUTABLE_PATH must be absolute');
  const { computeExecutablePath, Browser } = backend('@puppeteer/browsers');
  const { PUPPETEER_REVISIONS } = backend('puppeteer');
  const spec = browserKinds[kind];
  const cacheDir = resolve(local, 'browsers');
  const browser = Browser[spec.browser];
  const buildId = PUPPETEER_REVISIONS[spec.revision];
  return { kind, cacheDir, browser, buildId, install: !override,
    executablePath: override ?? computeExecutablePath({ cacheDir, browser, buildId }) };
}
function browserPath(env = process.env) {
  return browserConfig(env).executablePath;
}
async function bootstrap() {
  const env = { ...safeEnv(), PUPPETEER_SKIP_DOWNLOAD: 'true' };
  for (const directory of ['backend', 'frontend']) await npm(['ci', '--prefix', directory, '--include=dev', '--include=optional', '--no-audit', '--no-fund'], { env, timeout: 600000 });
  mkdirSync(resolve(root, 'logs'), { recursive: true });
  mkdirSync(local, { recursive: true });
  const browser = browserConfig();
  if (browser.install) {
    const { install } = backend('@puppeteer/browsers');
    console.log(`Installing the lockfile-pinned ${browser.kind} test browser into .local/browsers`);
    await install({ cacheDir: browser.cacheDir, browser: browser.browser, buildId: browser.buildId });
  }
  console.log('Bootstrap complete; no dotenv file, production connection or account credential was created');
}
async function doctor() {
  const errors = checkKnowledge(root);
  if (errors.length) throw new Error(errors.join('\n'));
  for (const name of ['sqlite3', 'pg', 'puppeteer']) backend(name);
  await run(process.execPath, ['scripts/flight.cjs', 'help'], { env: safeEnv(), capture: true });
  require('./flight-login.cjs');
  const { executablePath, kind } = browserConfig();
  if (!existsSync(executablePath)) throw new Error('Test browser missing; run npm run bootstrap');
  const browser = await backend('puppeteer').launch({ executablePath, headless: 'new', timeout: 20000, env: safeEnv() });
  try {
    const page = await browser.newPage();
    await page.setContent('<title>Local readiness</title>');
    if (await page.title() !== 'Local readiness') throw new Error('Browser readiness failed');
  } finally { await browser.close(); }
  const tracked = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, env: safeEnv(), encoding: 'utf8', timeout: 5000 });
  if (tracked.status === 0 && resolve(tracked.stdout.trim()) === root) {
    for (const name of skillNames) await run('git', ['ls-files', '--error-unmatch', `.claude/skills/${name}/SKILL.md`], { capture: true });
  }
  console.log(`Doctor passed: Node 24, native SQLite, PostgreSQL client, ${kind} browser, project skills and local links`);
}
function freePort(port = 0) {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { const selected = server.address().port; server.close(() => resolvePort(selected)); });
  });
}
async function until(check, milliseconds, label) {
  const deadline = Date.now() + milliseconds;
  do {
    if (await check()) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 200));
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}
function child(command, args, cwd, env, log) {
  const fd = openSync(log, 'a');
  const processChild = spawn(command, args, { cwd, env, stdio: ['ignore', fd, fd], detached: true });
  closeSync(fd);
  children.add(processChild);
  processChild.on('error', error => { processChild.startupError = error.code; });
  processChild.once('exit', () => { children.delete(processChild); });
  return processChild;
}
async function stop(processChild) {
  if (!processChild?.pid) return;
  try { process.kill(-processChild.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  await until(async () => {
    try { process.kill(-processChild.pid, 0); return false; } catch { return true; }
  }, 5000, 'child process shutdown').catch(() => {
    try { process.kill(-processChild.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  });
}
async function startDev(ports, watch = true) {
  await freePort(ports.backend);
  await freePort(ports.frontend);
  const runtime = resolve(local, watch && !ports.temporary ? 'dev' : `smoke-${randomBytes(5).toString('hex')}`);
  mkdirSync(runtime, { recursive: true });
  const database = resolve(runtime, 'flights.db');
  if (!existsSync(database)) copyFileSync(resolve(root, 'backend/data/flight-crawler.db'), database);
  const origin = `http://127.0.0.1:${ports.frontend}`;
  const api = `http://127.0.0.1:${ports.backend}`;
  const env = { ...safeEnv(), NODE_ENV: 'development', FLIGHT_IGNORE_ENV_FILE: 'true',
    HOST: '127.0.0.1', PORT: String(ports.backend), DB_DATABASE: database, CRAWLER_ENABLED: 'false', CRAWLER_AUTO_CRAWL: 'false',
    SITE_AUTH_ENABLED: 'false', FLIGHT_MCP_ENABLED: 'false', TRIP_AI_ENABLED: 'false', TRIP_LANGFUSE_ENABLED: 'false',
    CORS_ORIGIN: origin, VITE_API_BASE_URL: '/api', FLIGHT_DEV_API_URL: api };
  const nest = resolve(root, 'backend/node_modules/@nestjs/cli/bin/nest.js');
  const backendChild = child(process.execPath, watch ? [nest, 'start', '--watch'] : [resolve(root, 'backend/dist/main.js')],
    resolve(root, 'backend'), env, resolve(runtime, 'backend.log'));
  let frontendChild;
  let closing;
  const close = () => closing ??= (async () => {
    await Promise.all([stop(frontendChild), stop(backendChild)]);
    if (ports.temporary) rmSync(runtime, { recursive: true, force: true });
    cleanups.delete(close);
  })();
  cleanups.add(close);
  try {
    await until(async () => {
      if (backendChild.startupError || backendChild.exitCode !== null || backendChild.signalCode !== null) throw new Error('Backend exited before readiness (see .local logs)');
      return fetch(`${api}/api/health`, { signal: AbortSignal.timeout(1000) }).then(reply => reply.ok).catch(() => false);
    }, 90000, 'backend health (see .local logs)');
    frontendChild = child(process.execPath, [resolve(root, 'frontend/node_modules/vite/bin/vite.js'), '--host', '127.0.0.1',
      '--port', String(ports.frontend), '--strictPort'], resolve(root, 'frontend'), env, resolve(runtime, 'frontend.log'));
    await until(async () => {
      if (backendChild.startupError || backendChild.exitCode !== null || backendChild.signalCode !== null) throw new Error('Backend exited before readiness (see .local logs)');
      if (frontendChild.startupError || frontendChild.exitCode !== null || frontendChild.signalCode !== null) throw new Error('Frontend exited before readiness (see .local logs)');
      return fetch(origin, { signal: AbortSignal.timeout(1000) }).then(reply => reply.ok).catch(() => false);
    }, 30000, 'frontend readiness (see .local logs)');
    return { close, origin, api, runtime, processes: [backendChild, frontendChild] };
  } catch (error) { await close(); throw error; }
}
async function smoke() {
  await npm(['--prefix', 'backend', 'run', 'build']);
  const app = await startDev({ backend: await freePort(), frontend: await freePort() }, false);
  let browser;
  try {
    const health = await fetch(`${app.origin}/api/health`).then(reply => reply.json());
    if (health.status !== 'ok') throw new Error('Same-origin proxy is not serving backend JSON');
    const cities = await fetch(`${app.origin}/api/flights/cities`).then(reply => reply.json());
    if (!Array.isArray(cities.origins)) throw new Error('SQLite query failed');
    for (const path of ['/api/account', '/api/admin/mcp-users']) {
      const response = await fetch(app.origin + path);
      if (![401, 403, 503].includes(response.status)) throw new Error('Unconfigured account/admin access did not fail closed');
    }
    browser = await backend('puppeteer').launch({ executablePath: browserPath(), headless: 'new', env: safeEnv() });
    const page = await browser.newPage();
    const external = [];
    await page.setRequestInterception(true);
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === app.origin || url.protocol === 'data:') return void request.continue();
      external.push(url.origin);
      void request.abort();
    });
    await page.goto(app.origin, { waitUntil: 'networkidle0' });
    await page.waitForSelector('main form label[for="dateRange"]', { visible: true });
    await page.goto(`${app.origin}/#/route-planner`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('main form label[for="departureRange"]', { visible: true });
    if (external.length) throw new Error('Unexpected external network request in local startup');
    console.log('Startup passed: browser navigation, same-origin API, SQLite and denied account/admin access; no external requests');
  } finally { await browser?.close(); await app.close(); }
  for (const origin of [app.origin, app.api]) {
    if (await fetch(origin, { signal: AbortSignal.timeout(1000) }).then(() => true).catch(() => false)) throw new Error('A server survived shutdown');
  }
  rmSync(app.runtime, { recursive: true, force: true });
  console.log('Shutdown passed: both local servers stopped; disposable startup files removed');
}
async function databaseReady(database) {
  const client = new (backend('pg').Client)({ connectionString: database, connectionTimeoutMillis: 1000, query_timeout: 1000 });
  client.on('error', () => {});
  try { await client.connect(); await client.query('SELECT 1'); return true; }
  catch { return false; }
  finally { await client.end().catch(() => {}); }
}
async function regression() {
  const { assertDisposableDatabase } = require('../frontend/scripts/regression-coverage.cjs');
  let container;
  let starting;
  let removal;
  let dockerArgs = [];
  const cleanup = () => container ? (removal ??= (async () => {
    const created = await starting.then(() => true, () => false);
    try { await run('docker', [...dockerArgs, 'rm', '--force', container], { capture: true, timeout: 20000 }); }
    catch (error) { if (created) throw error; console.error('Disposable PostgreSQL startup failed; removal could not be confirmed'); }
  })()) : undefined;
  cleanups.add(cleanup);
  let database = process.env.TEST_TRIP_AI_DATABASE_URL;
  try {
    if (!database) {
      const context = await run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { capture: true });
      if (!context.startsWith('unix://')) throw new Error('Use a local Unix-socket Docker context for disposable tests');
      dockerArgs = ['--host', context];
      container = `flight-regression-${randomBytes(10).toString('hex')}`;
      starting = run('docker', [...dockerArgs, 'run', '--name', container, '--detach', '--rm', '--publish', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql/data:rw',
        '--env', 'POSTGRES_HOST_AUTH_METHOD=trust', '--env', 'POSTGRES_DB=flight_regression_test', 'postgres:16-bookworm'], { capture: true, timeout: 180000 });
      await starting;
      const address = await run('docker', [...dockerArgs, 'port', container, '5432/tcp'], { capture: true });
      if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error('Disposable PostgreSQL must bind loopback only');
      database = `postgresql://postgres@${address}/flight_regression_test`;
      await until(() => databaseReady(database), 30000, 'disposable PostgreSQL TCP query');
    }
    const forwarded = Object.fromEntries(['FLIGHT_UNIT_WORKERS', 'FLIGHT_E2E_WORKERS', 'FLIGHT_TEST_PIPELINE']
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    const env = { ...safeEnv(), ...forwarded, TEST_TRIP_AI_DATABASE_URL: assertDisposableDatabase(database),
      PUPPETEER_EXECUTABLE_PATH: browserPath() };
    await run(process.execPath, ['frontend/scripts/run-isolated-regression.cjs'], { env, timeout: 900000 });
  } finally { await cleanup(); cleanups.delete(cleanup); }
}
async function main() {
  const explicit = Object.fromEntries(['FLIGHT_TEST_BROWSER', 'PUPPETEER_EXECUTABLE_PATH', 'TEST_TRIP_AI_DATABASE_URL', 'FLIGHT_UNIT_WORKERS', 'FLIGHT_E2E_WORKERS', 'FLIGHT_TEST_PIPELINE']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  process.env = { ...safeEnv(), ...explicit };
  assertRuntime();
  let shuttingDown = false;
  const shutdown = async code => {
    if (shuttingDown) return;
    shuttingDown = true;
    await Promise.allSettled([...cleanups].map(cleanup => cleanup()));
    await Promise.allSettled([...children].map(stop));
    process.exit(code);
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void shutdown(signal === 'SIGINT' ? 130 : 143); });
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'dev') setTimeout(() => { console.error('Project command deadline exceeded'); void shutdown(1); }, 1200000).unref();
  if (command === 'dev') {
    const app = await startDev(parsePorts(args));
    console.log(`Local development ready: ${app.origin}; runtime: ${app.runtime}; crawler, login, MCP and paid AI disabled`);
    for (const processChild of app.processes) processChild.once('exit', () => { if (!shuttingDown) void shutdown(1); });
    return;
  }
  if (args.length) throw new Error('Unexpected command arguments');
  if (command === 'bootstrap') return bootstrap();
  if (command === 'doctor') return doctor();
  if (command === 'smoke') return smoke();
  if (command === 'test') return regression();
  throw new Error('Use bootstrap, doctor, dev, smoke or test');
}
module.exports = { assertRuntime, safeEnv, parsePorts, checkKnowledge, parseInstruction, databaseReady, browserConfig, browserPath };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
