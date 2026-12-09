const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { createServer } = require('node:net');
const { assertRuntime, safeEnv, parsePorts, checkKnowledge, databaseReady } = require('./project.cjs');
const root = resolve(__dirname, '..');

test('requires the same supported runtime as CI and both packages', () => {
  assertRuntime('24.22.1');
  for (const version of ['18.20.0', '20.19.0', '22.0.0', '25.0.0']) assert.throws(() => assertRuntime(version), /Node.js 24/);
  for (const directory of ['', 'backend', 'frontend']) {
    const pkg = JSON.parse(readFileSync(resolve(root, directory, 'package.json')));
    assert.equal(pkg.engines.node, '>=24 <25');
    assert.equal(readFileSync(resolve(root, directory, '.npmrc'), 'utf8').trim(), 'engine-strict=true');
  }
  assert.equal(readFileSync(resolve(root, '.nvmrc'), 'utf8').trim(), '24');
});

test('server subprocess environments exclude production, model, Node injection and database settings', () => {
  const input = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'NODE_OPTIONS', 'NODE_PATH', 'DB_DATABASE',
    'DEEPSEEK_API_KEY', 'FLIGHT_MCP_QUOTA_DATABASE_URL', 'TRIP_AI_ENABLED', 'SITE_AUTH_SECRET', 'GITHUB_TOKEN',
    'LANGFUSE_SECRET_KEY', 'PGPASSWORD', 'PGSSLMODE', 'PGOPTIONS', 'DOCKER_HOST', 'VITE_API_BASE_URL'].map(key => [key, 'synthetic']));
  assert.deepEqual(Object.keys(safeEnv(input)).sort(), ['HOME', 'LANG', 'PATH', 'TMPDIR']);
});

test('development ports are explicit, distinct and bounded', () => {
  assert.deepEqual(parsePorts([]), { backend: 3000, frontend: 8899, temporary: false });
  assert.deepEqual(parsePorts(['--backend-port', '3011', '--frontend-port', '8911']), { backend: 3011, frontend: 8911, temporary: false });
  assert.deepEqual(parsePorts(['--frontend-port', '5174']), { backend: 3000, frontend: 5174, temporary: false });
  assert.deepEqual(parsePorts(['--frontend-port', '5174', '--backend-port', '3001']), { backend: 3001, frontend: 5174, temporary: false });
  assert.deepEqual(parsePorts(['--temporary']), { backend: 3000, frontend: 8899, temporary: true });
  for (const args of [['--backend-port', '0'], ['--backend-port', '65536'], ['--backend-port', 'abc'],
    ['--backend-port', '8899'], ['--frontend-port', '1.5'], ['--unknown']]) assert.throws(() => parsePorts(args));
});

test('browser callers and historical crawler diagnostics use supported Puppeteer APIs', () => {
  for (const directory of ['.', 'backend', 'frontend/scripts', 'backend/src/modules/crawler']) {
    for (const file of readdirSync(resolve(root, directory)).filter(name => /\.(?:c?js|ts)$/.test(name))) {
      assert.doesNotMatch(readFileSync(resolve(root, directory, file), 'utf8'), /\.\s*(?:waitForTimeout|createIncognitoBrowserContext)\s*\(/, `${directory}/${file}`);
    }
  }
});

test('the optional crawler uses the managed browser cache only when it exists', () => {
  const { runInNewContext } = require('node:vm');
  const config = readFileSync(resolve(root, 'backend/.puppeteerrc.cjs'), 'utf8');
  for (const available of [false, true]) {
    const module = { exports: {} };
    runInNewContext(config, { module, __dirname: resolve(root, 'backend'), require: name => name === 'node:fs'
      ? { existsSync: file => { assert.equal(file, resolve(root, '.local/browsers')); return available; } } : require(name) });
    assert.equal(module.exports.cacheDirectory, available ? resolve(root, '.local/browsers') : undefined);
  }
});

test('clean-room context excludes diagnostic output as well as credentials and caches', () => {
  const patterns = new Set(readFileSync(resolve(root, '.dockerignore'), 'utf8').split('\n'));
  for (const pattern of ['**/*.log', '**/debug-screenshots', '**/debug-screenshots-view', '**/debug-*.png', '**/coverage', '**/.nyc_output', '**/*.tsbuildinfo']) assert(patterns.has(pattern), `Missing ${pattern}`);
});

test('project instructions are complete, internally linked and independent of personal files', () => {
  assert.deepEqual(checkKnowledge(root), []);
});

test('knowledge checks actually reject missing files, broken links and personal dependencies', () => {
  const temporary = mkdtempSync(resolve(tmpdir(), 'flight-portability-contract-'));
  try {
    writeFileSync(resolve(temporary, 'CLAUDE.md'), 'Use ~/.claude/private\n[missing](missing.md)\n');
    const errors = checkKnowledge(temporary);
    assert(errors.includes('Missing README.md'));
    assert(errors.includes('Machine-specific dependency in CLAUDE.md'));
    assert(errors.some(error => error.includes('Broken local link in CLAUDE.md')));
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('CI uses the declared runtime and contains a cache-free clean-machine gate', () => {
  const workflow = readFileSync(resolve(root, '.github/workflows/flight-regression.yml'), 'utf8');
  assert(!/node-version: 20/.test(workflow));
  assert.match(workflow, /node-version-file: \.nvmrc/);
  assert.match(workflow, /docker build --no-cache -f scripts\/clean-room.Dockerfile/);
  assert.match(workflow, /docker run --rm --init --shm-size=1g flight-crawler-clean/);
  assert(workflow.includes('native-macos:'));
  assert(workflow.includes('runs-on: macos-latest'));
  assert(workflow.includes('npm run bootstrap'));
});

test('safe Vite configuration ignores dotenv values rather than only overriding the API URL', async () => {
  const temporary = mkdtempSync(resolve(tmpdir(), 'flight-vite-contract-'));
  const previous = process.env.FLIGHT_IGNORE_ENV_FILE;
  const { resolveConfig } = await import('../frontend/node_modules/vite/dist/node/index.js');
  try {
    writeFileSync(resolve(temporary, '.env'), 'VITE_PORTABILITY_SENTINEL=synthetic\n');
    const inline = { root: temporary, configFile: resolve(root, 'frontend/vite.config.ts'), logLevel: 'silent' };
    delete process.env.FLIGHT_IGNORE_ENV_FILE;
    assert.equal((await resolveConfig(inline, 'serve')).env.VITE_PORTABILITY_SENTINEL, 'synthetic');
    process.env.FLIGHT_IGNORE_ENV_FILE = 'true';
    assert.equal((await resolveConfig(inline, 'serve')).env.VITE_PORTABILITY_SENTINEL, undefined);
    assert.equal((await resolveConfig(inline, 'build')).env.VITE_PORTABILITY_SENTINEL, undefined);
  } finally {
    if (previous === undefined) delete process.env.FLIGHT_IGNORE_ENV_FILE;
    else process.env.FLIGHT_IGNORE_ENV_FILE = previous;
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('database readiness requires PostgreSQL, not merely an open TCP socket', async () => {
  const sockets = new Set();
  const server = createServer(socket => { sockets.add(socket); socket.on('error', () => {}); });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  try {
    assert.equal(await databaseReady(`postgresql://postgres@127.0.0.1:${server.address().port}/flight_regression_test`), false);
    assert(sockets.size > 0);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('startup smoke checks page controls and removes only successful disposable runs', () => {
  const source = readFileSync(resolve(__dirname, 'project.cjs'), 'utf8');
  assert.match(source, /waitForSelector\('main form label\[for="dateRange"\]'/);
  assert.match(source, /waitForSelector\('main form label\[for="departureRange"\]'/);
  assert.match(source, /rmSync\(app\.runtime, \{ recursive: true, force: true \}\)/);
});

test('bootstrap includes its required dependency groups and tracks containers before launch', () => {
  const text = readFileSync(resolve(__dirname, 'project.cjs'), 'utf8');
  assert(text.includes("'--include=dev', '--include=optional'"));
  assert(text.includes("container = `flight-regression-${randomBytes(10).toString('hex')}`"));
  assert(text.includes("'--name', container"));
  assert(text.includes('await starting'));
  assert(text.includes('process.env = { ...safeEnv(), ...explicit }'));
});

test('safe HTML transformation suppresses speculative external connections', async () => {
  const { createServer } = await import('../frontend/node_modules/vite/dist/node/index.js');
  const previous = process.env.FLIGHT_IGNORE_ENV_FILE;
  process.env.FLIGHT_IGNORE_ENV_FILE = 'true';
  let server;
  try {
    server = await createServer({ root: resolve(root, 'frontend'), configFile: resolve(root, 'frontend/vite.config.ts'),
      logLevel: 'silent', server: { middlewareMode: true, hmr: false } });
    const html = await server.transformIndexHtml('/', '<html><head><title>Local</title><link rel="preconnect" href="https://example.test"><link rel="dns-prefetch" href="https://example.test"></head><body></body></html>');
    assert(!html.includes('example.test'));
    assert(html.includes('<title>Local</title>'));
  } finally {
    await server?.close();
    if (previous === undefined) delete process.env.FLIGHT_IGNORE_ENV_FILE;
    else process.env.FLIGHT_IGNORE_ENV_FILE = previous;
  }
});

test('safe startup ignores dotenv and never writes the tracked flight snapshot', () => {
  const app = readFileSync(resolve(root, 'backend/src/app.module.ts'), 'utf8');
  assert.match(app, /ignoreEnvFile:.*FLIGHT_IGNORE_ENV_FILE/);
  const source = readFileSync(resolve(__dirname, 'project.cjs'), 'utf8');
  assert.match(source, /FLIGHT_IGNORE_ENV_FILE: 'true'/);
  assert.match(source, /CRAWLER_ENABLED: 'false'/);
  assert.match(source, /SITE_AUTH_ENABLED: 'false'/);
  assert.match(source, /TRIP_AI_ENABLED: 'false'/);
  assert.match(source, /HOST: '127.0.0.1'/);
  assert(!readFileSync(resolve(root, 'start.sh'), 'utf8').includes('cp .env'));
});
