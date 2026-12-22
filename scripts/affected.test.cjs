const test = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const { resolve } = require('node:path');
const {
  parseAffectedArgs, planAffected, planChecks, filterCoveredChecks, cleanEnv,
  mapFrontendSourceE2E, mapBackendSourceE2E, rootContractTests, postgresSpecPaths,
} = require('./affected.cjs');
const { browserSuites, regressionContractTests } = require('../frontend/scripts/regression-coverage.cjs');

const unitSpec = 'backend/src/modules/crawler/json-query-gate.spec.ts';
const crawlerSpec = 'backend/src/modules/crawler/crawler.service.spec.ts';
const flightSpec = 'backend/src/modules/flight/flight.service.spec.ts';
const adminSpec = 'backend/src/modules/route/site-admin.spec.ts';
const pgSpec = 'backend/src/modules/route/trip-ai-budget.spec.ts';
const base = {
  allSpecs: [unitSpec, crawlerSpec, flightSpec, adminSpec, pgSpec],
  relatedSpecs: [],
  testCatalog: [],
  readFile: () => '',
  exists: () => true,
};

test('parses affected flags and rejects conflicting modes', () => {
  assert.deepEqual(parseAffectedArgs([]), {
    base: 'HEAD', 'dry-run': false, 'unit-only': false, 'e2e-only': false, 'no-checks': false, help: false,
  });
  const parsed = parseAffectedArgs(['--base', 'origin/main', '--dry-run', '--unit-only', '--no-checks']);
  assert.equal(parsed.base, 'origin/main');
  assert.equal(parsed['dry-run'], true);
  assert.equal(parsed['unit-only'], true);
  assert.equal(parsed['no-checks'], true);
  assert.throws(() => parseAffectedArgs(['--unit-only', '--e2e-only']), /mutually exclusive/);
  assert.throws(() => parseAffectedArgs(['--base=-bad']), /Invalid --base/);
});

test('directly changed tests run directly and PostgreSQL specs stay classified', () => {
  const direct = planAffected({ ...base, changed: [unitSpec] });
  assert.deepEqual(direct.unitSpecs, [unitSpec]);
  assert.deepEqual(direct.postgresSpecs, []);
  assert.equal(direct.needsDatabase, false);
  assert.deepEqual(direct.e2e, []);

  const pg = planAffected({ ...base, changed: [pgSpec] });
  assert.deepEqual(pg.postgresSpecs, [pgSpec]);
  assert.deepEqual(pg.unitSpecs, []);
  assert.equal(pg.needsDatabase, true);
  assert.ok(postgresSpecPaths.has(pgSpec));

  const nodeTest = planAffected({ ...base, changed: ['frontend/scripts/trip-cost.test.cjs'] });
  assert.ok(nodeTest.nodeTests.includes('frontend/scripts/trip-cost.test.cjs'));

  const nativeAuth = planAffected({ ...base, changed: ['backend/auth/site-password.test.cjs'] });
  assert.ok(nativeAuth.nodeTests.includes('backend/auth/site-password.test.cjs'));
  assert.equal(nativeAuth.needsDatabase, true);
});

test('maps related specs and scans backend fixture references', () => {
  const fixture = 'backend/src/modules/crawler/fixtures/airport-options.json';
  const plan = planAffected({
    ...base,
    changed: ['backend/src/modules/flight/flight.service.ts', fixture],
    relatedSpecs: [flightSpec],
    readFile: file => file === crawlerSpec ? `const fixture = '${fixture}';` : '',
  });
  assert.deepEqual(plan.unitSpecs, [crawlerSpec, flightSpec]);
  assert.deepEqual(plan.fallbacks, []);
  assert.deepEqual(plan.e2e, []);
});

test('falls back to all backend specs when changed source has no related spec', () => {
  const plan = planAffected({
    ...base,
    changed: ['backend/src/modules/flight/flight.service.ts'],
    relatedSpecs: [],
  });
  assert.deepEqual(plan.unitSpecs, [adminSpec, crawlerSpec, flightSpec, unitSpec].sort());
  assert.deepEqual(plan.postgresSpecs, [pgSpec]);
  assert.ok(plan.fallbacks.some(message => message.includes('no related Jest specs')));
  assert.equal(plan.needsDatabase, true);
});

test('maps frontend modules to browser suites and falls back conservatively for unknown source', () => {
  const mapped = planAffected({ ...base, changed: ['frontend/src/pages/DestinationQuery.tsx'] });
  assert.deepEqual(mapped.e2e.map(suite => suite.name).sort(),
    ['account', 'destination-preview', 'flight-map-navigation', 'guide', 'search-performance', 'share-link']);
  assert.equal(mapped.needsFrontendBuild, true);
  assert.equal(mapped.needsBackendBuild, false);
  assert.equal(mapped.needsDatabase, false);
  assert.deepEqual(mapped.fallbacks, []);
  assert.ok(mapFrontendSourceE2E('frontend/src/pages/Account.tsx').includes('password-auth-ui'));

  const unknown = planAffected({ ...base, changed: ['frontend/src/pages/UnknownFeature.tsx'] });
  assert.equal(unknown.e2e.length, browserSuites.length);
  assert.ok(unknown.fallbacks.some(message => message.includes('unmapped frontend source')));
  assert.equal(unknown.needsBackendBuild, true);
  assert.equal(unknown.needsDatabase, true);
});

test('shared trip, admin, cookie and route utility files map without falling back to every suite', () => {
  for (const file of [
    'frontend/src/components/GuestTripAgent.tsx',
    'frontend/src/components/TripMascot.tsx',
    'frontend/src/components/TripResult.tsx',
    'frontend/src/components/TripToolActivity.module.css',
    'frontend/src/utils/trip-process.ts',
    'frontend/src/pages/TripFuture.tsx',
    'frontend/src/api/trip-future.ts',
  ]) {
    const mapped = planAffected({ ...base, changed: [file] });
    assert.equal(mapped.fallbacks.length, 0, file);
    assert.ok(mapped.e2e.some(suite => suite.name === 'trip-streaming-ui'), file);
  }
  const cookie = planAffected({ ...base, changed: ['frontend/src/utils/cookie.ts'] });
  assert.equal(cookie.fallbacks.length, 0);
  assert.ok(cookie.e2e.some(suite => suite.name === 'destination-preview'));
  assert.ok(cookie.e2e.some(suite => suite.name === 'user-management'));
  const admin = planAffected({ ...base, changed: ['frontend/src/pages/DataManagement.tsx'] });
  assert.deepEqual(admin.e2e.map(suite => suite.name), ['user-management']);
  assert.equal(admin.fallbacks.length, 0);
  const provider = planAffected({ ...base, changed: ['frontend/src/AppProviders.tsx'] });
  assert.equal(provider.e2e.length, browserSuites.length);
  assert.equal(provider.fallbacks.length, 0);
  for (const file of [
    'backend/src/modules/route/dto/plan-route.dto.ts',
    'backend/src/modules/route/entities/query-cache.entity.ts',
    'backend/src/modules/route/utils/flight-graph.ts',
  ]) assert.deepEqual(mapBackendSourceE2E(file), []);
  assert.ok(mapBackendSourceE2E('backend/src/modules/route/utils/leave-days.ts').includes('trip-streaming-ui'));
});

test('every current source file has an explicit affected mapping', () => {
  const root = resolve(__dirname, '..');
  const walk = dir => readdirSync(resolve(root, dir), { withFileTypes: true }).flatMap(entry => {
    const rel = `${dir}/${entry.name}`;
    return entry.isDirectory() ? walk(rel) : [rel];
  });
  for (const file of walk('frontend/src').filter(file => /\.(?:ts|tsx|css)$/.test(file) && !/\.test\./.test(file))) {
    assert.notEqual(mapFrontendSourceE2E(file), null, `unmapped frontend source: ${file}`);
  }
  for (const file of walk('backend/src').filter(file => file.endsWith('.ts') && !file.endsWith('.spec.ts'))) {
    assert.notEqual(mapBackendSourceE2E(file), null, `unmapped backend source: ${file}`);
  }
});

test('maps backend modules and marks shared-database browser suites', () => {
  const auth = planAffected({
    ...base,
    changed: ['backend/src/modules/route/site-auth.service.ts'],
    relatedSpecs: [adminSpec],
  });
  assert.deepEqual(auth.e2e.map(suite => suite.name).sort(),
    ['database-budget', 'history-retention', 'oauth-local-provider', 'password-auth-ui', 'trip-costs-ui', 'user-management']);
  assert.equal(auth.needsBackendBuild, true);
  assert.equal(auth.needsDatabase, true);
  assert.deepEqual(auth.fallbacks, []);

  const crawler = planAffected({
    ...base,
    changed: ['backend/src/modules/crawler/crawler.service.ts'],
    relatedSpecs: [crawlerSpec],
  });
  assert.deepEqual(crawler.unitSpecs, [crawlerSpec]);
  assert.deepEqual(crawler.e2e, []);
  assert.deepEqual(crawler.fallbacks, []);
  assert.deepEqual(mapBackendSourceE2E('backend/src/modules/maintenance/retention.service.ts'), ['database-budget', 'history-retention']);

  const unknown = planAffected({
    ...base,
    changed: ['backend/src/modules/route/unknown-feature.ts'],
    relatedSpecs: [adminSpec],
  });
  assert.equal(unknown.e2e.length, browserSuites.length);
  assert.ok(unknown.fallbacks.some(message => message.includes('unmapped backend source')));
});

test('scans contract tests for fixture and source references', () => {
  const catalogTest = 'frontend/scripts/sample.test.cjs';
  const plan = planAffected({
    ...base,
    changed: ['backend/src/modules/route/trip-cost.ts'],
    relatedSpecs: ['backend/src/modules/route/trip-cost.spec.ts'],
    testCatalog: [catalogTest, 'frontend/scripts/other.test.cjs'],
    readFile: file => file === catalogTest ? "requires('../../backend/src/modules/route/trip-cost.ts')" : '',
  });
  assert.ok(plan.nodeTests.includes(catalogTest));
  assert.ok(!plan.nodeTests.includes('frontend/scripts/other.test.cjs'));
});

test('browser suites are selected when their scripts reference a changed fixture', () => {
  const fixture = 'frontend/scripts/fixtures/example-map.json';
  const smokePath = 'frontend/scripts/smoke-flight-map.cjs';
  const plan = planAffected({
    ...base,
    changed: [fixture],
    testCatalog: [],
    readFile: file => file === smokePath ? `const fixture = '${fixture}';` : '',
  });
  assert.deepEqual(plan.e2e.map(suite => suite.name), ['flight-map-navigation']);
  assert.deepEqual(plan.fallbacks, []);
});

test('tooling, smoke and broad configuration changes select the right contracts and suites', () => {
  const scripts = planAffected({ ...base, changed: ['scripts/flight.cjs'] });
  for (const contract of rootContractTests) assert.ok(scripts.nodeTests.includes(contract));
  assert.equal(scripts.e2e.length, 0);

  const coverage = planAffected({ ...base, changed: ['frontend/scripts/regression-coverage.cjs'] });
  for (const contract of regressionContractTests) assert.ok(coverage.nodeTests.includes(contract));

  const smoke = planAffected({ ...base, changed: ['frontend/scripts/smoke-account.cjs'] });
  assert.deepEqual(smoke.e2e.map(suite => suite.name), ['account']);
  assert.ok(smoke.nodeTests.includes('frontend/scripts/regression-coverage.test.cjs'));

  const unregistered = planAffected({ ...base, changed: ['frontend/scripts/smoke-brand-new.cjs'] });
  assert.ok(unregistered.fallbacks.some(message => message.includes('unregistered browser smoke')));
});

test('default checks target changed packages and lint without mutating files', () => {
  const backendChecks = planChecks(['backend/src/modules/flight/flight.service.ts']);
  assert.deepEqual(backendChecks.map(check => check.name), ['typecheck:backend', 'lint:backend-changed']);
  assert.deepEqual(backendChecks[1].args.slice(-1), ['src/modules/flight/flight.service.ts']);
  assert.equal(backendChecks[1].cwd, 'backend');
  assert.ok(backendChecks[1].args.includes('--no-fix'));

  const frontendChecks = planChecks(['frontend/src/pages/Account.tsx']);
  assert.deepEqual(frontendChecks.map(check => check.name), ['typecheck:frontend', 'lint:frontend-changed']);

  const scriptChecks = planChecks(['scripts/flight.cjs']);
  assert.deepEqual(scriptChecks.map(check => check.name), ['lint:root']);

  const smokeChecks = planChecks(['frontend/scripts/smoke-account.cjs']);
  assert.deepEqual(smokeChecks.map(check => check.name), ['lint:changed-scripts']);

  assert.deepEqual(planChecks(['backend/src/modules/flight/flight.service.ts'], { noChecks: true }), []);
  assert.deepEqual(planChecks([]), []);
});

test('a pending frontend build already covers frontend typecheck', () => {
  const checks = planChecks(['frontend/src/pages/UsageGuide.tsx']);
  assert.deepEqual(filterCoveredChecks(checks, { frontendBuild: false }).map(check => check.name),
    ['typecheck:frontend', 'lint:frontend-changed']);
  assert.deepEqual(filterCoveredChecks(checks, { frontendBuild: true }).map(check => check.name),
    ['lint:frontend-changed']);
  const backendChecks = planChecks(['backend/src/modules/flight/flight.service.ts']);
  assert.deepEqual(filterCoveredChecks(backendChecks, { frontendBuild: true }).map(check => check.name),
    ['typecheck:backend', 'lint:backend-changed']);
});

test('test subprocess environments exclude credentials, model flags and Node injection', () => {
  const env = cleanEnv({
    PATH: '/bin', HOME: '/home/test', TMPDIR: '/tmp/fixture', LANG: 'C', CI: '1',
    PUPPETEER_EXECUTABLE_PATH: '/browser', FLIGHT_UNIT_WORKERS: '2', FLIGHT_E2E_WORKERS: '3',
    DEEPSEEK_API_KEY: 'secret', FLIGHT_MCP_QUOTA_DATABASE_URL: 'postgresql://prod/db',
    TRIP_AI_ENABLED: 'true', TRIP_LANGFUSE_ENABLED: 'true', NODE_OPTIONS: '--require evil', NODE_PATH: '/evil',
    TEST_TRIP_AI_DATABASE_URL: 'postgresql://prod/flight_regression_test', GITHUB_TOKEN: 'secret',
  });
  assert.equal(env.NODE_ENV, 'test');
  assert.equal(env.DB_DATABASE, ':memory:');
  assert.equal(env.CRAWLER_ENABLED, 'false');
  assert.equal(env.FLIGHT_IGNORE_ENV_FILE, 'true');
  assert.equal(env.VITE_API_BASE_URL, '/api');
  assert.equal(env.PUPPETEER_EXECUTABLE_PATH, '/browser');
  assert.equal(env.FLIGHT_UNIT_WORKERS, '2');
  assert.equal(env.FLIGHT_E2E_WORKERS, '3');
  for (const key of ['DEEPSEEK_API_KEY', 'FLIGHT_MCP_QUOTA_DATABASE_URL', 'TRIP_AI_ENABLED', 'TRIP_LANGFUSE_ENABLED',
    'NODE_OPTIONS', 'NODE_PATH', 'TEST_TRIP_AI_DATABASE_URL', 'GITHUB_TOKEN']) {
    assert.equal(env[key], undefined, `${key} must not reach test subprocesses`);
  }
  assert.doesNotMatch(JSON.stringify(env), /secret|postgresql:\/\/prod|--require/);
});
