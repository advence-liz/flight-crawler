const { spawnSync } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { browserSuites, assertDisposableDatabase, stepStatus } = require('./regression-coverage.cjs');

const root = resolve(__dirname, '../..');
const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'CI', 'LANG', 'PUPPETEER_EXECUTABLE_PATH', 'XDG_CACHE_HOME']
  .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
Object.assign(env, { DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false', FLIGHT_IGNORE_ENV_FILE: 'true', VITE_API_BASE_URL: '/api' });
const rows = [];
function step(name, args, { ready = true, nodeEnv = 'test' } = {}) {
  const started = performance.now();
  const result = ready ? spawnSync(args[0], args.slice(1), { cwd: root, env: { ...env, NODE_ENV: nodeEnv }, stdio: 'inherit', timeout: 180_000 }) : undefined;
  const status = stepStatus(result);
  rows.push({ name, status, ms: Math.round(performance.now() - started) });
  if (result?.error) console.error(`${name}: ${result.error.code ?? 'spawn failed'}`);
  return status === 'passed';
}

let dbReady = false;
try { env.TEST_TRIP_AI_DATABASE_URL = assertDisposableDatabase(process.env.TEST_TRIP_AI_DATABASE_URL); dbReady = true; }
catch (error) { console.error(`PostgreSQL preflight: ${error.message}`); }
step('project-portability-contracts', ['npm', 'run', 'test:contracts']);
step('regression-contracts', [process.execPath, '--test', 'frontend/scripts/friendly-links.test.cjs', 'frontend/scripts/trip-streaming.test.cjs', 'frontend/scripts/trip-agent-ux.test.cjs', 'frontend/scripts/trip-cost.test.cjs', 'frontend/scripts/database-budget.test.cjs', 'frontend/scripts/history-retention.test.cjs', 'frontend/scripts/password-auth.test.cjs', 'frontend/scripts/regression-coverage.test.cjs', 'frontend/scripts/regression-mcp.test.mjs',
  'frontend/scripts/regression-snapshot.test.mjs', 'frontend/scripts/regression-production-auth.test.mjs', 'frontend/scripts/trip-regression-workflow.test.mjs']);
const backend = step('backend-build', ['npm', '--prefix', 'backend', 'run', 'build']);
// Vite's --mode does not override NODE_ENV; serve the same React build as production.
const frontend = step('frontend-build', ['npm', '--prefix', 'frontend', 'run', 'build'], { nodeEnv: 'production' });
step('backend-tests-postgres', ['npm', '--prefix', 'backend', 'test', '--', '--runInBand'], { ready: dbReady });
step('password-auth-postgres', [process.execPath, '--test', 'backend/auth/site-password.test.cjs'], { ready: backend && dbReady });
for (const [name, script] of browserSuites) {
  step(name, [process.execPath, `frontend/scripts/${script}`], { ready: frontend
    && (!['trip-assistant-ui', 'trip-streaming-ui', 'trip-costs-ui'].includes(name) || backend) && (!['database-budget', 'history-retention', 'user-management', 'oauth-local-provider', 'password-auth-ui', 'trip-costs-ui'].includes(name) || (backend && dbReady)) });
}
const summary = '\n| Isolated check | Status | Time (ms) |\n|---|---|---:|\n'
  + rows.map(row => `| ${row.name} | ${row.status} | ${row.ms} |`).join('\n') + '\n';
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
if (rows.some(row => row.status !== 'passed')) process.exitCode = 1;
