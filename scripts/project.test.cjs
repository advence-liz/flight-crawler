const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, relative, matchesGlob, sep } = require('node:path');
const { createServer } = require('node:net');
const { assertRuntime, safeEnv, parsePorts, checkKnowledge, parseInstruction, databaseReady, browserConfig, browserPath } = require('./project.cjs');
const root = resolve(__dirname, '..');

test('business CLI entry and its safety contracts are registered', () => {
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.flight, 'node scripts/flight.cjs');
  for (const file of ['scripts/flight.test.cjs', 'scripts/flight-login.test.cjs']) assert(pkg.scripts['test:contracts'].includes(file));
});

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

test('production uses the same backend build entry as isolated regression', () => {
  const production = readFileSync(resolve(root, 'render-build.sh'), 'utf8');
  assert.match(production, /^npm run build\s*$/m);
  assert.doesNotMatch(production, /tsconfig\.prod\.json|npx nest build/);
  const regression = readFileSync(resolve(root, 'frontend/scripts/run-isolated-regression.cjs'), 'utf8');
  assert(regression.includes("['npm', '--prefix', 'backend', 'run', 'build']"));
});

test('production daily crawl opts into the JSON strategy in shared job env', () => {
  const workflow = readFileSync(resolve(root, '.github/workflows/daily-crawl.yml'), 'utf8');
  const job = workflow.split('crawl-and-publish:')[1].split('steps:')[0];
  assert.match(job, /^\s+CRAWLER_STRATEGY:\s*['"]?json['"]?\s*(?:#.*)?$/m);
});

test('production daily crawl audits accuracy and stability before publishing', () => {
  const workflow = readFileSync(resolve(root, '.github/workflows/daily-crawl.yml'), 'utf8');
  const auditStep = workflow.indexOf('audit-crawl-health.cjs');
  const publishStep = workflow.indexOf('最终覆盖门禁并发布 db 和首页快照到 data 分支');
  assert(auditStep > 0 && publishStep > auditStep);
  assert.match(workflow, /--closed --expect-strategy json --previous "\$PREVIOUS_DB"/);
  assert.match(workflow, /name: crawl-health-\$\{\{ github\.run_id \}\}/);
});

test('production backend build excludes test specs so optional puppeteer is not compiled', () => {
  const config = JSON.parse(readFileSync(resolve(root, 'backend/tsconfig.build.json'), 'utf8'));
  assert.equal(config.extends, './tsconfig.json');
  const patterns = [].concat(config.exclude ?? []);
  const specs = [];
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = resolve(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.spec\.ts$/.test(entry.name)) specs.push(relative(resolve(root, 'backend'), full));
    }
  };
  walk(resolve(root, 'backend/src'));
  assert.ok(specs.length > 0);
  for (const file of specs) assert(patterns.some(pattern => matchesGlob(file, pattern)), `Spec compiled by production build: ${file}`);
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

test('headless shell is an explicit dev/regression opt-in without changing the default browser', () => {
  const defaults = browserConfig({});
  assert.equal(defaults.kind, 'chrome');
  assert.equal(defaults.install, true);
  assert(defaults.executablePath.includes(`${sep}chrome${sep}`));
  const shell = browserConfig({ FLIGHT_TEST_BROWSER: 'headless-shell' });
  assert.equal(shell.kind, 'headless-shell');
  assert.equal(shell.install, true);
  assert(shell.executablePath.includes(`${sep}chrome-headless-shell${sep}`));
  assert.equal(shell.buildId, defaults.buildId);
  const override = browserConfig({ FLIGHT_TEST_BROWSER: 'headless-shell', PUPPETEER_EXECUTABLE_PATH: '/custom/browser' });
  assert.equal(override.install, false);
  assert.equal(override.executablePath, '/custom/browser');
  assert.throws(() => browserPath({ FLIGHT_TEST_BROWSER: 'firefox' }), /chrome or headless-shell/);
  assert.throws(() => browserPath({ PUPPETEER_EXECUTABLE_PATH: 'relative/browser' }), /must be absolute/);
  const source = readFileSync(resolve(__dirname, 'project.cjs'), 'utf8');
  assert(source.includes("'FLIGHT_TEST_BROWSER', 'PUPPETEER_EXECUTABLE_PATH'"));
  assert(source.includes('await install({ cacheDir: browser.cacheDir, browser: browser.browser, buildId: browser.buildId })'));
});

test('clean-room PostgreSQL encoding is explicit rather than inherited from its locale', () => {
  const setup = readFileSync(resolve(root, 'scripts/container-check.sh'), 'utf8');
  assert.match(setup, /"\$PG_BIN\/initdb"[^\n]*--encoding=UTF8/);
});

test('clean-room context excludes diagnostic output as well as credentials and caches', () => {
  const patterns = new Set(readFileSync(resolve(root, '.dockerignore'), 'utf8').split('\n'));
  for (const pattern of ['**/*.log', '**/debug-screenshots', '**/debug-screenshots-view', '**/debug-*.png', '**/coverage', '**/.nyc_output', '**/*.tsbuildinfo']) assert(patterns.has(pattern), `Missing ${pattern}`);
});

test('clean-room database exclusions retain SQLite implementation and test source files', () => {
  const patterns = readFileSync(resolve(root, '.dockerignore'), 'utf8').split('\n').filter(pattern => pattern.includes('.sqlite'));
  for (const file of ['backend/src/modules/maintenance/retention.sqlite.ts', 'backend/src/modules/maintenance/retention.sqlite.spec.ts']) {
    assert(!patterns.some(pattern => matchesGlob(file, pattern)), `Source excluded from build: ${file}`);
  }
  for (const file of ['data/test.sqlite', 'data/test.sqlite3', 'data/test.sqlite-wal', 'data/test.sqlite-shm',
    'data/test.sqlite-journal', 'data/test.sqlite3-wal', 'data/test.sqlite3-shm']) {
    assert(patterns.some(pattern => matchesGlob(file, pattern)), `Database file included in build: ${file}`);
  }
});

test('the reusable maintenance skill is included in Git and clean-room distributions', () => {
  const gitPatterns = new Set(readFileSync(resolve(root, '.gitignore'), 'utf8').split('\n'));
  const dockerPatterns = new Set(readFileSync(resolve(root, '.dockerignore'), 'utf8').split('\n'));
  assert(gitPatterns.has('!/.claude/skills/project-self-maintenance/'));
  assert(dockerPatterns.has('!.claude/skills/project-self-maintenance'));
  const evals = JSON.parse(readFileSync(resolve(root, '.claude/skills/project-self-maintenance/evals/evals.json'), 'utf8'));
  assert.equal(evals.skill_name, 'project-self-maintenance');
  assert(evals.evals.length >= 3);
});

test('instruction metadata accepts YAML lists, CSV, folded descriptions, field order and CRLF', () => {
  const rule = parseInstruction('---\r\npaths:\r\n  - "src/api/**"\r\n  - "src/auth/**"\r\n---\r\n# Rule\r\n适用：认证改动。', 'rule');
  assert.deepEqual(rule.metadata.paths, ['src/api/**', 'src/auth/**']);
  assert.equal(rule.body, '# Rule\r\n适用：认证改动。');
  assert.equal(parseInstruction('---\npaths: "src/api/**,src/auth/**"\n---\n# Rule', 'rule').metadata.paths, 'src/api/**,src/auth/**');
  const skill = parseInstruction('---\ndescription: >-\n  Build and test\n  the project.\nname: portable-test\n---\n# Workflow', 'skill');
  assert.equal(skill.metadata.name, 'portable-test');
  assert.equal(skill.metadata.description, 'Build and test the project.');
});

test('instruction metadata rejects malformed YAML, empty paths and ignored rule fields', () => {
  for (const text of ['# No metadata', '---\npaths: [broken\n---\n# Rule', '---\n- src/**\n---\n# Rule',
    '---\npaths: src/**\npaths: other/**\n---\n# Rule', '---\npaths: []\n---\n# Rule', '---\npaths: [src/**, 42]\n---\n# Rule',
    '---\npaths: ""\n---\n# Rule', '---\npaths: src/**\nwhen: hidden scenario\n---\n# Rule']) {
    assert.throws(() => parseInstruction(text, 'rule'), /metadata|paths|ignored/i, text);
  }
  for (const text of ['---\nname: valid-name\ndescription: true\n---\n# Workflow',
    '---\nname: bad name\ndescription: Test\n---\n# Workflow', '---\nname: valid-name\ndescription: Test\n---\n']) {
    assert.throws(() => parseInstruction(text, 'skill'), /metadata|body/i, text);
  }
});

test('every declared rule pattern matches an existing source file', () => {
  const files = ['backend/src', 'backend/auth', 'frontend/src'].flatMap(directory =>
    readdirSync(resolve(root, directory), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
      .map(entry => relative(root, resolve(entry.parentPath, entry.name))));
  for (const file of readdirSync(resolve(root, '.claude/rules'))) {
    const { metadata } = parseInstruction(readFileSync(resolve(root, '.claude/rules', file), 'utf8'), 'rule');
    const patterns = Array.isArray(metadata.paths) ? metadata.paths : metadata.paths.split(',').map(pattern => pattern.trim());
    for (const pattern of patterns) assert(files.some(source => matchesGlob(source, pattern)), `Stale rule pattern in ${file}: ${pattern}`);
  }
});

test('merge policy requires actual PR jobs and applies to administrators', () => {
  const policy = JSON.parse(readFileSync(resolve(root, '.github/branch-protection.json'), 'utf8'));
  const { load } = require('../backend/node_modules/js-yaml');
  const workflow = load(readFileSync(resolve(root, '.github/workflows/flight-regression.yml'), 'utf8'));
  assert.equal(policy.enforce_admins, true);
  assert.equal(policy.required_status_checks.strict, true);
  assert.equal(policy.required_pull_request_reviews.required_approving_review_count, 0);
  assert.deepEqual(policy.required_status_checks.checks.map(check => check.context).sort(), ['clean-machine', 'isolated', 'native-macos']);
  for (const check of policy.required_status_checks.checks) {
    assert.equal(check.app_id, 15368);
    assert(workflow.jobs[check.context].if.startsWith("github.event_name == 'pull_request' ||"));
  }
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
