const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { randomBytes } = require('node:crypto');
const {
  browserSuites, browserSuiteRequirementsFor, regressionContractTests, assertDisposableDatabase,
} = require('../frontend/scripts/regression-coverage.cjs');
const postgresSpecs = require('../backend/jest.postgres-specs.cjs');
const { unitWorkers, e2eWorkers } = require('./test-workers.cjs');
const { runStep, runPool, printResult, stopChildren } = require('./step-runner.cjs');

const root = path.resolve(__dirname, '..');
const AUTH_NATIVE_TEST = 'backend/auth/site-password.test.cjs';
const SEPARATE_LANE_TESTS = new Set(['scripts/context.test.cjs', 'scripts/dev-lifecycle.test.cjs']);
const rootContractTests = Object.freeze([
  'scripts/project.test.cjs',
  'scripts/flight.test.cjs',
  'scripts/flight-login.test.cjs',
  'scripts/render-snapshot.test.cjs',
  'backend/scripts/check-crawl-coverage.test.cjs',
  'backend/scripts/audit-crawl-health.test.cjs',
  'backend/scripts/test-config.test.cjs',
  'scripts/test-infra.test.cjs',
  'scripts/step-runner.test.cjs',
  'scripts/affected.test.cjs',
]);
const postgresSpecPaths = new Set(postgresSpecs.map(file => `backend/src/${file}`));
const browserSuiteByName = new Map(browserSuites);
const backendSuiteNames = browserSuites
  .map(([name]) => name)
  .filter(name => browserSuiteRequirementsFor(name).needsBackend);

const authBrowserSuites = ['oauth-local-provider', 'password-auth-ui', 'user-management', 'database-budget', 'history-retention', 'trip-costs-ui'];
const accountAuthSuites = ['account', ...authBrowserSuites];
const tripBrowserSuites = ['trip-assistant-ui', 'trip-streaming-ui', 'trip-guest-ui', 'trip-costs-ui', 'history-retention', 'database-budget'];
const publicDataSuites = ['destination-preview', 'search-performance', 'share-link', 'flight-map-navigation', 'account', 'guide'];
const quotaBrowserSuites = ['password-auth-ui', 'user-management', 'database-budget', 'history-retention', 'trip-assistant-ui', 'trip-streaming-ui', 'trip-costs-ui'];
const allBrowserSuites = browserSuites.map(([name]) => name);
const abortSignalSuites = [...new Set([...accountAuthSuites, ...tripBrowserSuites])];

const frontendRules = [
  [/^frontend\/src\/api\/abort-signal\.ts$/, abortSignalSuites],
  [/^frontend\/src\/(?:pages\/Account\.|components\/PasswordAuth\.|components\/RecoveryCodes\.|api\/site-auth\.ts$|hooks\/useSiteSession\.ts$)/, accountAuthSuites],
  [/^frontend\/src\/(?:pages\/Analytics\.|api\/(?:analytics|usage)\.ts$|analytics\/pageview\.ts$|components\/PageviewTracker\.tsx$)/, ['website-analytics']],
  [/^frontend\/src\/(?:pages\/DestinationQuery\.|api\/flight\.ts$|api\/airport\.ts$|api\/route\.ts$|utils\/cities\.ts$|utils\/datetime\.ts$|utils\/snapshot-cache\.ts$)/, publicDataSuites],
  [/^frontend\/src\/utils\/cookie\.ts$/, [...publicDataSuites, 'user-management']],
  [/^frontend\/src\/pages\/(?:FlightMap|RoutePlanner)\./, ['flight-map-navigation', 'search-performance', 'share-link']],
  [/^frontend\/src\/utils\/flight-map-geo\.ts$/, ['flight-map-navigation']],
  [/^frontend\/src\/assets\/china-map\.json$/, ['flight-map-navigation']],
  [/^frontend\/src\/(?:components\/ShareLinkModal\.|utils\/share\.ts$)/, ['share-link']],
  [/^frontend\/src\/pages\/UsageGuide\./, ['guide']],
  [/^frontend\/src\/pages\/(?:TripLab|AiSettings)\./, ['trip-assistant-ui', 'trip-costs-ui']],
  [/^frontend\/src\/(?:components\/(?:TripAgent|TripAgentHost|TripMascot|TripResult|TripToolActivity|TripMarkdown|GuestTripAgent)\.|api\/(?:ai-trip|trip-chat-transport)\.ts$|utils\/trip-)/, tripBrowserSuites],
  [/^frontend\/src\/(?:components\/TripCostStatistics\.|api\/trip-cost\.ts$)/, ['trip-costs-ui', 'trip-assistant-ui']],
  [/^frontend\/src\/pages\/(?:AirportManagement|CacheManagement|CronManagement|DataManagement|FlightManagement)\./, ['user-management']],
  [/^frontend\/src\/pages\/DatabaseBudget\./, ['database-budget']],
  [/^frontend\/src\/(?:pages\/UserManagement\.|api\/mcp-users\.ts$)/, ['user-management', 'trip-costs-ui']],
  [/^frontend\/src\/pages\/CliAuthorize\./, ['oauth-local-provider']],
  [/^frontend\/src\/(?:App\.tsx$|AppProviders\.tsx$|main\.tsx$|index\.css$|components\/Layout\.|api\/index\.ts$)/, allBrowserSuites],
  [/^frontend\/src\/components\/CuteLoader\./, allBrowserSuites],
  [/^frontend\/src\/components\/(?:Trip|GuestTrip)/, tripBrowserSuites],
  [/^frontend\/src\/pages\/Trip/, tripBrowserSuites],
  [/^frontend\/src\/api\/trip-/, tripBrowserSuites],
];

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function parseAffectedArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: 'string', default: 'HEAD' },
      'dry-run': { type: 'boolean', default: false },
      'unit-only': { type: 'boolean', default: false },
      'e2e-only': { type: 'boolean', default: false },
      'no-checks': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  });
  if (values.help) return { ...values };
  if (values['unit-only'] && values['e2e-only']) throw new Error('--unit-only and --e2e-only are mutually exclusive');
  if (!values.base || values.base.startsWith('-')) throw new Error('Invalid --base ref');
  return { ...values };
}

function mapFrontendSourceE2E(file) {
  for (const [pattern, suites] of frontendRules) if (pattern.test(file)) return suites;
  return null;
}

function mapBackendSourceE2E(file) {
  if (file === 'backend/auth/site-auth.cjs' || file === 'backend/auth/site-password.cjs') return authBrowserSuites;
  if (file.startsWith('backend/auth/')) return [];
  if (file.startsWith('backend/src/modules/route/')) {
    if (file.startsWith('backend/src/modules/route/dto/') || file.startsWith('backend/src/modules/route/entities/')) return [];
    if (file === 'backend/src/modules/route/utils/leave-days.ts') return tripBrowserSuites;
    if (file.startsWith('backend/src/modules/route/utils/')) return [];
    const base = path.posix.basename(file).replace(/\.ts$/, '');
    if (/^(?:site-auth\.module|site-auth\.service|site-password|site-account\.controller)/.test(base)) return authBrowserSuites;
    if (/^(?:flight-mcp-quota|flight-mcp-users\.controller|flight-mcp\.controller)/.test(base)) return quotaBrowserSuites;
    if (/^(?:trip-|ai-trip|deepseek)/.test(base)) return tripBrowserSuites;
    if (/^(?:route\.(?:service|controller|module)|round-trip\.service|route-performance|flight-site-priority)/.test(base)) return [];
    return null;
  }
  if (file.startsWith('backend/src/modules/maintenance/')) return ['database-budget', 'history-retention'];
  // Crawler, flight data and analytics modules are covered by backend specs and read-only data lanes;
  // browser smokes for those pages use intercepted API fixtures rather than the built backend.
  if (file.startsWith('backend/src/modules/')) return [];
  if (file.startsWith('backend/src/')) return backendSuiteNames;
  return null;
}

function planAffected({
  changed = [],
  allSpecs = [],
  relatedSpecs = [],
  testCatalog = [...rootContractTests, ...regressionContractTests],
  readFile = () => '',
  exists = () => true,
}) {
  const changedFiles = [...new Set(changed.map(toPosix))].sort();
  const unitSpecs = new Set();
  const postgresSpecSet = new Set();
  const nodeTests = new Set();
  const e2e = new Set();
  const fallbacks = [];
  const textCache = new Map();
  let fallbackE2E = false;

  const read = file => {
    if (!textCache.has(file)) {
      let text = '';
      try { text = String(readFile(file) ?? ''); } catch { text = ''; }
      textCache.set(file, text);
    }
    return textCache.get(file);
  };
  const addSpec = spec => {
    const file = toPosix(spec);
    if (!exists(file)) return;
    if (postgresSpecPaths.has(file)) postgresSpecSet.add(file);
    else unitSpecs.add(file);
  };
  const addNode = file => {
    const target = toPosix(file);
    if (exists(target)) nodeTests.add(target);
  };
  const addE2E = name => {
    if (!browserSuiteByName.has(name)) throw new Error(`Unknown browser suite mapping: ${name}`);
    e2e.add(name);
  };
  const hasBroadRootChange = changedFiles.some(file => (
    (file.startsWith('scripts/') && !/\.test\.(?:cjs|mjs)$/.test(file))
    || ['package.json', 'CLAUDE.md', 'README.md', '.dockerignore', '.nvmrc'].includes(file)
    || file.startsWith('.github/') || file.startsWith('.claude/') || file.startsWith('docs/')
  ));
  if (hasBroadRootChange) for (const test of rootContractTests) addNode(test);
  if (changedFiles.some(file => file.startsWith('frontend/scripts/')
    && !/\.test\.(?:cjs|mjs)$/.test(file) && !/^frontend\/scripts\/smoke-.*\.cjs$/.test(file))) {
    for (const test of regressionContractTests) addNode(test);
  }
  if (changedFiles.some(file => /^frontend\/scripts\/smoke-.*\.cjs$/.test(file) || file === 'frontend/scripts/regression-coverage.cjs')) {
    addNode('frontend/scripts/regression-coverage.test.cjs');
  }

  const backendSourceFiles = [];
  const backendFallbackReasons = [];
  for (const file of changedFiles) {
    const base = path.posix.basename(file);
    if (file.startsWith('backend/src/') && /\.spec\.ts$/.test(file)) {
      addSpec(file);
      addNode('backend/scripts/test-config.test.cjs');
    }
    if (/\.test\.(?:cjs|mjs)$/.test(file)) addNode(file);
    if (file.startsWith('frontend/scripts/smoke-')) {
      const suite = browserSuites.find(([, script]) => `frontend/scripts/${script}` === file);
      if (suite) addE2E(suite[0]);
      else fallbacks.push(`unregistered browser smoke: ${file}`);
    }
    if (/^backend\/(?:jest\.[^/]+\.js|jest\.postgres-specs\.cjs)$/.test(file)) {
      backendFallbackReasons.push(`backend test configuration changed: ${file}`);
      addNode('backend/scripts/test-config.test.cjs');
    }
    if (/^backend\/(?:package(?:-lock)?\.json|tsconfig[^/]*\.json)$/.test(file)) {
      backendFallbackReasons.push(`backend build/dependency configuration changed: ${file}`);
      fallbackE2E = true;
      fallbacks.push(`backend build/dependency configuration changed; running all browser suites: ${file}`);
      addNode('backend/scripts/test-config.test.cjs');
    }
    if (/^frontend\/(?:package(?:-lock)?\.json|vite\.config\.ts|tsconfig[^/]*\.json|index\.html)$/.test(file)) {
      fallbackE2E = true;
      fallbacks.push(`frontend build/dependency configuration changed; running all browser suites: ${file}`);
    }

    if (file.startsWith('backend/src/') && !/\.spec\.ts$/.test(file)) {
      if (file.endsWith('.ts')) {
        if (exists(file)) backendSourceFiles.push(file);
        else backendFallbackReasons.push(`backend source was removed or is unavailable: ${file}`);
      } else {
        const matches = allSpecs.filter(spec => {
          const text = read(spec);
          return text.includes(base) || text.includes(file);
        });
        if (matches.length) matches.forEach(addSpec);
        else backendFallbackReasons.push(`no backend spec references changed fixture: ${file}`);
      }
    }
    if (file.startsWith('backend/auth/') && !/\.test\.(?:cjs|mjs)$/.test(file)) {
      addNode(AUTH_NATIVE_TEST);
      const mapped = mapBackendSourceE2E(file);
      if (mapped === null) {
        fallbackE2E = true;
        fallbacks.push(`unmapped backend source; running all browser suites: ${file}`);
      } else mapped.forEach(addE2E);
    } else if (file.startsWith('backend/src/') && !/\.spec\.ts$/.test(file)) {
      const mapped = mapBackendSourceE2E(file);
      if (mapped === null) {
        fallbackE2E = true;
        fallbacks.push(`unmapped backend source; running all browser suites: ${file}`);
      } else mapped.forEach(addE2E);
    }
    if (file.startsWith('frontend/src/')) {
      const mapped = mapFrontendSourceE2E(file);
      if (mapped === null) {
        fallbackE2E = true;
        fallbacks.push(`unmapped frontend source; running all browser suites: ${file}`);
      } else mapped.forEach(addE2E);
    }
  }

  for (const [name, script] of browserSuites) {
    const scriptPath = `frontend/scripts/${script}`;
    const text = read(scriptPath);
    if (!text) continue;
    const matched = changedFiles.some(file => {
      if (file === scriptPath) return false;
      const base = path.posix.basename(file);
      return text.includes(file) || (base.length >= 4 && text.includes(base));
    });
    if (matched) addE2E(name);
  }

  for (const test of testCatalog) {
    const target = toPosix(test);
    if (!exists(target) || target === AUTH_NATIVE_TEST) continue;
    if (nodeTests.has(target)) continue;
    const text = read(target);
    if (!text) continue;
    const matched = changedFiles.some(file => {
      if (file === target) return false;
      const base = path.posix.basename(file);
      if (text.includes(file)) return true;
      return base.length >= 4 && text.includes(base);
    });
    if (matched) addNode(target);
  }

  for (const spec of relatedSpecs) addSpec(spec);
  if (backendSourceFiles.length > 0 && relatedSpecs.length === 0) {
    backendFallbackReasons.push(`no related Jest specs found for: ${backendSourceFiles.join(', ')}`);
  }
  if (backendFallbackReasons.length) {
    for (const spec of allSpecs) addSpec(spec);
    for (const reason of backendFallbackReasons) fallbacks.push(`running all backend specs: ${reason}`);
  }
  if (fallbackE2E) {
    e2e.clear();
    for (const [name] of browserSuites) e2e.add(name);
  }

  const selectedE2E = browserSuites
    .filter(([name]) => e2e.has(name))
    .map(([name, script]) => ({ name, script, ...browserSuiteRequirementsFor(name) }));
  const nodeTestList = [...nodeTests].sort();
  const pgList = [...postgresSpecSet].sort();
  return {
    changed: changedFiles,
    unitSpecs: [...unitSpecs].sort(),
    postgresSpecs: pgList,
    nodeTests: nodeTestList,
    e2e: selectedE2E,
    needsDatabase: pgList.length > 0 || nodeTestList.includes(AUTH_NATIVE_TEST) || selectedE2E.some(suite => suite.needsDatabase),
    needsFrontendBuild: selectedE2E.length > 0,
    needsBackendBuild: selectedE2E.some(suite => suite.needsBackend),
    fallbacks,
  };
}

function planChecks(changed = [], { noChecks = false, exists = () => true } = {}) {
  if (noChecks) return [];
  const files = [...new Set(changed.map(toPosix))];
  const existing = file => exists(file);
  const checks = [];
  if (files.some(file => /^backend\/(?:src|auth)\/|^backend\/(?:package(?:-lock)?\.json|tsconfig[^/]*\.json)$/.test(file))) {
    checks.push({
      name: 'typecheck:backend', command: 'node', cwd: 'root',
      args: ['backend/node_modules/typescript/bin/tsc', '--noEmit', '-p', 'backend/tsconfig.json'], nodeEnv: 'test',
    });
  }
  if (files.some(file => /^frontend\/(?:src\/|package(?:-lock)?\.json$|vite\.config\.ts$|tsconfig[^/]*\.json$)/.test(file))) {
    checks.push({
      name: 'typecheck:frontend', command: 'node', cwd: 'root',
      args: ['frontend/node_modules/typescript/bin/tsc', '--noEmit', '-p', 'frontend/tsconfig.json'], nodeEnv: 'test',
    });
  }
  if (files.some(file => /^scripts\/.*\.(?:cjs|mjs|js)$/.test(file) && existing(file))) {
    checks.push({ name: 'lint:root', command: 'npm', cwd: 'root', args: ['run', 'lint'], nodeEnv: 'test' });
  }
  const scriptFiles = files.filter(file => (
    /^(?:frontend\/scripts|backend\/scripts|backend\/auth)\/.*\.(?:cjs|mjs|js)$/.test(file) && existing(file)
  ));
  if (scriptFiles.length) {
    checks.push({
      name: 'lint:changed-scripts', command: 'node', cwd: 'root',
      args: ['backend/node_modules/eslint/bin/eslint.js', '--no-eslintrc', '--config', '.eslintrc.cjs', ...scriptFiles], nodeEnv: 'test',
    });
  }
  const backendTs = files.filter(file => /^backend\/src\/.*\.ts$/.test(file) && existing(file));
  if (backendTs.length) {
    checks.push({
      name: 'lint:backend-changed', command: 'node', cwd: 'backend',
      args: ['node_modules/eslint/bin/eslint.js', '--no-fix', ...backendTs.map(file => file.slice('backend/'.length))], nodeEnv: 'test',
    });
  }
  const frontendTs = files.filter(file => /^frontend\/src\/.*\.(?:ts|tsx)$/.test(file) && existing(file));
  if (frontendTs.length) {
    checks.push({
      name: 'lint:frontend-changed', command: 'node', cwd: 'frontend',
      args: ['node_modules/eslint/bin/eslint.js', ...frontendTs.map(file => file.slice('frontend/'.length))], nodeEnv: 'test',
    });
  }
  return checks;
}

function filterCoveredChecks(checks, { frontendBuild = false } = {}) {
  return frontendBuild ? checks.filter(check => check.name !== 'typecheck:frontend') : checks;
}

function cleanEnv(source = process.env, { nodeEnv = 'test' } = {}) {
  const { safeEnv } = require('./project.cjs');
  const env = { ...safeEnv(source) };
  for (const key of ['CI', 'PUPPETEER_EXECUTABLE_PATH', 'XDG_CACHE_HOME', 'FLIGHT_UNIT_WORKERS', 'FLIGHT_E2E_WORKERS']) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  Object.assign(env, {
    NODE_ENV: nodeEnv, DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false',
    FLIGHT_IGNORE_ENV_FILE: 'true', VITE_API_BASE_URL: '/api',
  });
  return env;
}

function runGit(args, source = process.env) {
  const { safeEnv } = require('./project.cjs');
  const result = spawnSync('git', args, { cwd: root, env: safeEnv(source), encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${(result.stderr || result.error?.message || '').trim() || 'unknown error'}`);
  }
  return result.stdout;
}

function changedFilesFromGit(base = 'HEAD', source = process.env) {
  if (!base || base.startsWith('-')) throw new Error('Invalid --base ref');
  runGit(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], source);
  const splitZero = output => output.split('\0').map(value => toPosix(value)).filter(Boolean);
  const tracked = splitZero(runGit(['diff', '--name-only', '-z', base, '--'], source));
  const untracked = splitZero(runGit(['ls-files', '--others', '--exclude-standard', '-z'], source))
    .filter(file => {
      try { return !fs.lstatSync(path.resolve(root, file)).isSymbolicLink(); } catch { return true; }
    });
  return [...new Set([...tracked, ...untracked])].sort();
}

function repoExists(file) {
  try { return fs.statSync(path.resolve(root, file)).isFile(); } catch { return false; }
}

function readRepoFile(file) {
  try { return fs.readFileSync(path.resolve(root, file), 'utf8'); } catch { return ''; }
}

function walkFiles(relDir, predicate) {
  const base = path.resolve(root, relDir);
  if (!fs.existsSync(base)) return [];
  const files = [];
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && predicate(toPosix(path.relative(root, full)))) files.push(toPosix(path.relative(root, full)));
    }
  };
  visit(base);
  return files.sort();
}

function discoverBackendSpecs() {
  return walkFiles('backend/src', file => file.endsWith('.spec.ts'));
}

function discoverNodeTestCatalog() {
  const staticTests = [...rootContractTests, ...regressionContractTests, AUTH_NATIVE_TEST];
  const scanned = [
    ...walkFiles('scripts', file => /\.test\.(?:cjs|mjs)$/.test(file)),
    ...walkFiles('backend/scripts', file => /\.test\.(?:cjs|mjs)$/.test(file)),
    ...walkFiles('frontend/scripts', file => /\.test\.(?:cjs|mjs)$/.test(file)),
    ...walkFiles('backend/auth', file => /\.test\.(?:cjs|mjs)$/.test(file)),
  ];
  return [...new Set([...staticTests, ...scanned])].filter(file => !SEPARATE_LANE_TESTS.has(file)).filter(repoExists).sort();
}

function backendRelatedSpecs(sourceFiles, source = process.env) {
  if (!sourceFiles.length) return { specs: [], failed: false };
  const args = ['--experimental-vm-modules', 'backend/node_modules/jest/bin/jest.js', '--config', 'backend/jest.config.js',
    '--listTests', '--findRelatedTests', ...sourceFiles.map(file => path.resolve(root, file))];
  const result = spawnSync(process.execPath, args, {
    cwd: root, env: cleanEnv(source), encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    return { specs: [], failed: true, error: (result.error?.message || result.stderr || '').trim().split('\n')[0] || 'Jest failed' };
  }
  const specs = result.stdout.split('\n').map(line => line.trim()).filter(Boolean)
    .map(line => toPosix(path.relative(root, line)))
    .filter(file => file.startsWith('backend/src/') && file.endsWith('.spec.ts') && repoExists(file));
  return { specs: [...new Set(specs)].sort(), failed: false };
}

let activeContainer = null;
function removeActiveContainer(source = process.env) {
  if (!activeContainer) return;
  const { container, dockerArgs } = activeContainer;
  activeContainer = null;
  const { safeEnv } = require('./project.cjs');
  spawnSync('docker', [...dockerArgs, 'rm', '--force', container], {
    env: safeEnv(source), encoding: 'utf8', timeout: 20000,
  });
}

function dockerSync(args, source, timeout = 30000) {
  const { safeEnv } = require('./project.cjs');
  const result = spawnSync('docker', args, { env: safeEnv(source), encoding: 'utf8', timeout });
  if (result.error || result.status !== 0) {
    throw new Error(`Docker command failed: ${(result.stderr || result.error?.message || '').trim() || 'unknown error'}`);
  }
  return result.stdout.trim();
}

async function startDisposableDatabase(source = process.env) {
  if (source.TEST_TRIP_AI_DATABASE_URL) {
    return { url: assertDisposableDatabase(source.TEST_TRIP_AI_DATABASE_URL), cleanup: async () => {} };
  }
  const context = dockerSync(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], source);
  if (!context.startsWith('unix://')) throw new Error('Use a local Unix-socket Docker context for disposable tests');
  const dockerArgs = ['--host', context];
  const container = `flight-regression-${randomBytes(10).toString('hex')}`;
  activeContainer = { container, dockerArgs };
  try {
    dockerSync([...dockerArgs, 'run', '--name', container, '--detach', '--rm', '--publish', '127.0.0.1::5432',
      '--tmpfs', '/var/lib/postgresql/data:rw', '--env', 'POSTGRES_HOST_AUTH_METHOD=trust',
      '--env', 'POSTGRES_DB=flight_regression_test', 'postgres:16-bookworm'], source, 180000);
    const address = dockerSync([...dockerArgs, 'port', container, '5432/tcp'], source);
    if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error('Disposable PostgreSQL must bind loopback only');
    const url = assertDisposableDatabase(`postgresql://postgres@${address}/flight_regression_test`);
    const { databaseReady } = require('./project.cjs');
    const deadline = Date.now() + 30000;
    let ready = false;
    do {
      ready = await databaseReady(url);
      if (!ready) await new Promise(resolveWait => setTimeout(resolveWait, 200));
    } while (!ready && Date.now() < deadline);
    if (!ready) throw new Error('Timed out waiting for disposable PostgreSQL');
    return {
      url,
      cleanup: async () => { removeActiveContainer(source); },
    };
  } catch (error) {
    removeActiveContainer(source);
    throw error;
  }
}

function describePlan(plan, checks, args, workers) {
  const lines = [];
  lines.push(`Affected test plan (base: ${args.base})`);
  lines.push(`Changed files (${plan.changed.length}):`);
  for (const file of plan.changed) lines.push(`  ${file}`);
  const section = (label, items) => {
    lines.push(`${label} (${items.length}):`);
    for (const item of items) lines.push(`  ${item}`);
  };
  section('Backend unit specs', plan.unitSpecs);
  section('Backend PostgreSQL specs', plan.postgresSpecs);
  section('Node tests', plan.nodeTests);
  section('Browser E2E suites', plan.e2e.map(suite => suite.name));
  section('Checks', checks.map(check => `${check.name}: ${[check.command, ...check.args].join(' ')}`));
  if (plan.fallbacks.length) section('Fallbacks', plan.fallbacks);
  lines.push(`Flags: unit-only=${args['unit-only']} e2e-only=${args['e2e-only']} no-checks=${args['no-checks']} dry-run=${args['dry-run']}`);
  lines.push(`Workers: unit=${workers.unit} e2e=${workers.e2e}; database needed=${plan.needsDatabase}; frontend build=${args['unit-only'] ? false : plan.needsFrontendBuild}; backend build=${args['unit-only'] ? false : plan.needsBackendBuild}`);
  return lines.join('\n');
}

function commandFor(task) {
  const command = task.command === 'node' ? process.execPath : task.command;
  const cwd = task.cwd === 'root' ? root : path.resolve(root, task.cwd);
  return { command, args: task.args, cwd };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseAffectedArgs(argv);
  if (args.help) {
    console.log('Usage: npm run test:affected -- [--base <ref>] [--dry-run] [--unit-only] [--e2e-only] [--no-checks]');
    return;
  }
  const { assertRuntime, browserPath } = require('./project.cjs');
  assertRuntime();
  const workers = { unit: unitWorkers(process.env), e2e: e2eWorkers(process.env) };
  const changed = changedFilesFromGit(args.base, process.env);
  if (!changed.length) {
    console.log(`No changed files against ${args.base}`);
    return;
  }
  const allSpecs = discoverBackendSpecs();
  const catalog = discoverNodeTestCatalog();
  const relatedInput = changed.filter(file => /^backend\/src\/.*\.ts$/.test(file) && !/\.spec\.ts$/.test(file) && repoExists(file));
  const related = backendRelatedSpecs(relatedInput, process.env);
  const plan = planAffected({
    changed, allSpecs, relatedSpecs: related.specs, testCatalog: catalog,
    readFile: readRepoFile, exists: repoExists,
  });
  if (related.failed) plan.fallbacks.push(`Jest related-test discovery failed; running all backend specs: ${related.error}`);
  const activeUnit = !args['e2e-only'];
  const activeE2E = !args['unit-only'];
  const buildFrontend = activeE2E && plan.needsFrontendBuild;
  const buildBackend = activeE2E && plan.needsBackendBuild;
  const checks = filterCoveredChecks(planChecks(changed, { noChecks: args['no-checks'], exists: repoExists }),
    { frontendBuild: buildFrontend });
  if (args['dry-run']) {
    console.log(describePlan(plan, checks, args, workers));
    return;
  }

  let puppeteerPath;
  if (activeE2E && plan.e2e.length) {
    try { puppeteerPath = browserPath(); } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
  }
  const baseEnv = cleanEnv(process.env);
  const rows = [];
  let failed = false;
  const record = result => {
    rows.push({ name: result.name, status: result.status, ms: result.ms });
    if (result.status !== 'passed') failed = true;
    return result;
  };
  const executeTask = async (task, env = baseEnv) => {
    const { command, args: commandArgs, cwd } = commandFor(task);
    const taskEnv = { ...env, ...(task.env ?? {}), NODE_ENV: task.nodeEnv ?? 'test' };
    const result = await runStep(task.name, [command, ...commandArgs], { cwd, env: taskEnv, timeout: 180_000 });
    printResult(result);
    return result;
  };

  let database;
  try {
    const checksAndBuilds = [
      ...checks,
      ...(buildFrontend ? [{ name: 'frontend-build', command: 'npm', cwd: 'root', args: ['--prefix', 'frontend', 'run', 'build'], nodeEnv: 'production' }] : []),
      ...(buildBackend ? [{ name: 'backend-build', command: 'npm', cwd: 'root', args: ['--prefix', 'backend', 'run', 'build'], nodeEnv: 'test' }] : []),
    ].map((task, index) => ({ ...task, index }));
    if (checksAndBuilds.length) {
      // Checks and builds write only ignored build artifacts; run them before dependent E2E suites.
      const checkResults = await runPool(checksAndBuilds, {
        concurrency: Math.min(4, checksAndBuilds.length),
        execute: task => executeTask(task, baseEnv),
      });
      for (const result of checkResults) if (result) record(result);
    }
    const phaseOneResults = new Map(rows.map(row => [row.name, row]));
    const buildsOk = (!buildFrontend || phaseOneResults.get('frontend-build')?.status === 'passed')
      && (!buildBackend || phaseOneResults.get('backend-build')?.status === 'passed');

    const unitNeedsDatabase = activeUnit
      && (plan.postgresSpecs.length > 0 || plan.nodeTests.includes(AUTH_NATIVE_TEST));
    const e2eNeedsDatabase = activeE2E && buildsOk && plan.e2e.some(suite => suite.needsDatabase);
    if (plan.needsDatabase && (unitNeedsDatabase || e2eNeedsDatabase)) database = await startDisposableDatabase(process.env);
    const env = { ...baseEnv };
    if (database?.url) env.TEST_TRIP_AI_DATABASE_URL = database.url;
    if (puppeteerPath) env.PUPPETEER_EXECUTABLE_PATH = puppeteerPath;

    if (activeUnit) {
      const unitTasks = [];
      if (plan.nodeTests.length) {
        unitTasks.push({ name: 'node-tests', command: 'node', cwd: 'root', args: ['--test', ...plan.nodeTests], nodeEnv: 'test' });
      }
      if (plan.unitSpecs.length) {
        unitTasks.push({
          name: 'backend-unit', command: 'node', cwd: 'backend', nodeEnv: 'test',
          args: ['--experimental-vm-modules', 'node_modules/jest/bin/jest.js', '--config', 'jest.unit.config.js',
            '--runTestsByPath', ...plan.unitSpecs.map(file => file.slice('backend/'.length))],
          env: { FLIGHT_UNIT_WORKERS: String(Math.min(workers.unit, plan.unitSpecs.length)) },
        });
      }
      if (plan.postgresSpecs.length) {
        unitTasks.push({
          name: 'backend-postgres', command: 'node', cwd: 'backend', nodeEnv: 'test',
          args: ['--experimental-vm-modules', 'node_modules/jest/bin/jest.js', '--config', 'jest.postgres.config.js',
            '--runInBand', '--runTestsByPath', ...plan.postgresSpecs.map(file => file.slice('backend/'.length))],
        });
      }
      if (unitTasks.length) {
        const unitResults = await runPool(unitTasks.map((task, index) => ({ ...task, index })), {
          concurrency: Math.min(3, unitTasks.length),
          execute: task => executeTask(task, env),
        });
        for (const result of unitResults) if (result) record(result);
      }
    }

    if (activeE2E && plan.e2e.length) {
      if (!buildsOk) {
        console.error('Skipping affected browser suites because a required build failed');
        failed = true;
        for (const suite of plan.e2e) rows.push({ name: suite.name, status: 'not_run', ms: 0 });
      } else {
        const tasks = plan.e2e.map((suite, index) => ({
          index, name: suite.name, script: suite.script, group: suite.group,
        }));
        const e2eResults = await runPool(tasks, {
          concurrency: workers.e2e,
          execute: async task => {
            const result = await runStep(task.name, [process.execPath, `frontend/scripts/${task.script}`], {
              cwd: root, env: { ...env, NODE_ENV: 'test' }, timeout: 180_000,
            });
            printResult(result);
            return result;
          },
        });
        for (const result of e2eResults) if (result) record(result);
      }
    }
  } finally {
    if (database) await database.cleanup();
  }

  const summary = '\n| Affected check | Status | Time (ms) |\n|---|---|---:|\n'
    + rows.map(row => `| ${row.name} | ${row.status} | ${row.ms} |`).join('\n') + '\n';
  console.log(summary);
  if (!rows.length) console.log('No affected tests or checks were selected.');
  if (failed) process.exitCode = 1;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    removeActiveContainer(process.env);
    stopChildren();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  });
}

module.exports = {
  parseAffectedArgs, planAffected, planChecks, filterCoveredChecks, cleanEnv, changedFilesFromGit,
  mapFrontendSourceE2E, mapBackendSourceE2E, discoverBackendSpecs, discoverNodeTestCatalog,
  backendRelatedSpecs, startDisposableDatabase, rootContractTests, postgresSpecPaths,
};

if (require.main === module) main().catch(error => {
  console.error(error.message);
  removeActiveContainer(process.env);
  stopChildren();
  process.exitCode = 1;
});
