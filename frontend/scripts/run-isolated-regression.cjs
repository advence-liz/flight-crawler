const { appendFileSync } = require('node:fs');
const { resolve } = require('node:path');
const {
  browserSuites, browserSuiteRequirementsFor, regressionContractTests,
  assertDisposableDatabase,
} = require('./regression-coverage.cjs');
const { unitWorkers, e2eWorkers, pipelineEnabled } = require('../../scripts/test-workers.cjs');
const { runStep, runPool, printResult, stopChildren } = require('../../scripts/step-runner.cjs');

const root = resolve(__dirname, '../..');
const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'CI', 'LANG', 'PUPPETEER_EXECUTABLE_PATH', 'XDG_CACHE_HOME',
  'FLIGHT_UNIT_WORKERS', 'FLIGHT_E2E_WORKERS']
  .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
Object.assign(env, { DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false', FLIGHT_IGNORE_ENV_FILE: 'true', VITE_API_BASE_URL: '/api' });

function rowOf(result) {
  return { name: result.name, status: result.status, ms: result.ms };
}

function notRun(name) {
  return { name, status: 'not_run', ms: 0 };
}

const stepOrder = [
  'project-portability-contracts',
  'regression-contracts',
  'backend-build',
  'cache-sweep-memory',
  'frontend-build',
  'backend-tests-unit',
  'backend-tests-postgres',
  'password-auth-postgres',
  ...browserSuites.map(([name]) => name),
];

async function main() {
  const workers = { unit: unitWorkers(process.env), e2e: e2eWorkers(process.env) };
  const pipeline = pipelineEnabled(process.env);
  env.FLIGHT_UNIT_WORKERS = String(workers.unit);
  env.FLIGHT_E2E_WORKERS = String(workers.e2e);
  console.log(`Test workers: unit=${workers.unit} e2e=${workers.e2e}; pipeline=${pipeline ? 'on' : 'off'}`);
  const results = new Map();
  const record = result => {
    results.set(result.name, result);
    return result;
  };
  let dbReady = false;
  try { env.TEST_TRIP_AI_DATABASE_URL = assertDisposableDatabase(process.env.TEST_TRIP_AI_DATABASE_URL); dbReady = true; }
  catch (error) { console.error(`PostgreSQL preflight: ${error.message}`); }

  const runSuitePool = async suites => {
    if (!suites.length) return;
    const tasks = suites.map((suite, index) => ({
      index, name: suite.name, script: suite.script, group: suite.group,
    }));
    await runPool(tasks, {
      concurrency: workers.e2e,
      execute: async task => {
        const result = await runStep(task.name, [process.execPath, `frontend/scripts/${task.script}`], {
          cwd: root, env: { ...env, NODE_ENV: 'test' }, timeout: 180_000,
        });
        printResult(result);
        return record(result);
      },
    });
  };

  const runEngineTask = task => {
    if (task.ready === false) return Promise.resolve(record(notRun(task.name)));
    return runStep(task.name, task.args, {
      cwd: root, env: { ...env, NODE_ENV: task.nodeEnv }, timeout: 180_000,
    }).then(result => {
      printResult(result);
      return record(result);
    });
  };

  const suiteDefinitions = browserSuites.map(([name, script], index) => {
    const requirements = browserSuiteRequirementsFor(name);
    return { index, name, script, ...requirements };
  });
  const suiteReady = (suite, frontend, backend) => frontend && (!suite.needsBackend || backend);

  if (pipeline) {
    // High-core machines overlap independent backend checks with static browser suites; database
    // browser suites still wait for backend PostgreSQL tests so shared public/trip_chat tables never overlap.
    const engineTasks = [
      { name: 'project-portability-contracts', args: ['npm', 'run', 'test:contracts'], nodeEnv: 'test' },
      { name: 'regression-contracts', args: [process.execPath, '--test', ...regressionContractTests], nodeEnv: 'test' },
      { name: 'backend-build', args: ['npm', '--prefix', 'backend', 'run', 'build'], nodeEnv: 'test' },
      { name: 'frontend-build', args: ['npm', '--prefix', 'frontend', 'run', 'build'], nodeEnv: 'production' },
      { name: 'backend-tests-postgres', args: ['npm', '--prefix', 'backend', 'run', 'test:postgres'], nodeEnv: 'test', ready: dbReady },
      { name: 'password-auth-postgres', args: [process.execPath, '--test', 'backend/auth/site-password.test.cjs'], nodeEnv: 'test', ready: dbReady },
    ];
    const engine = new Map(engineTasks.map(task => [task.name, runEngineTask(task)]));
    const frontendResult = await engine.get('frontend-build');
    const backendResult = await engine.get('backend-build');
    const frontend = frontendResult.status === 'passed';
    const backend = backendResult.status === 'passed';
    // Start the worker-heavy unit suite after builds so it does not delay the browser pool or builds.
    const unit = runEngineTask({ name: 'backend-tests-unit', args: ['npm', '--prefix', 'backend', 'run', 'test:unit'], nodeEnv: 'test' });
    // The memory guardrail boots the built backend and runs a real sweep, so it waits for backend-build.
    const memory = runEngineTask({ name: 'cache-sweep-memory', args: ['npm', '--prefix', 'backend', 'run', 'memory:check'], nodeEnv: 'test', ready: backend });
    await runSuitePool(suiteDefinitions.filter(suite => !suite.needsDatabase && suiteReady(suite, frontend, backend)));
    await Promise.all([engine.get('backend-tests-postgres'), engine.get('password-auth-postgres')]);
    await runSuitePool(suiteDefinitions.filter(suite => suite.needsDatabase && dbReady && suiteReady(suite, frontend, backend)));
    await Promise.all([...engine.values(), unit, memory]);
  } else {
    const stageOne = [
      { name: 'project-portability-contracts', args: ['npm', 'run', 'test:contracts'], nodeEnv: 'test' },
      { name: 'regression-contracts', args: [process.execPath, '--test', ...regressionContractTests], nodeEnv: 'test' },
      { name: 'backend-build', args: ['npm', '--prefix', 'backend', 'run', 'build'], nodeEnv: 'test' },
      // Vite's --mode does not override NODE_ENV; serve the same React build as production.
      { name: 'frontend-build', args: ['npm', '--prefix', 'frontend', 'run', 'build'], nodeEnv: 'production' },
    ].map((task, index) => ({ ...task, index }));
    const first = await runPool(stageOne, {
      concurrency: 4,
      execute: async task => {
        const result = await runStep(task.name, task.args, { cwd: root, env: { ...env, NODE_ENV: task.nodeEnv }, timeout: 180_000 });
        printResult(result);
        return record(result);
      },
    });
    const backend = first.find(result => result.name === 'backend-build').status === 'passed';
    const frontend = first.find(result => result.name === 'frontend-build').status === 'passed';

    const stageTwo = [
      { name: 'backend-tests-unit', args: ['npm', '--prefix', 'backend', 'run', 'test:unit'], ready: true },
      { name: 'backend-tests-postgres', args: ['npm', '--prefix', 'backend', 'run', 'test:postgres'], ready: dbReady },
      { name: 'password-auth-postgres', args: [process.execPath, '--test', 'backend/auth/site-password.test.cjs'], ready: dbReady },
      { name: 'cache-sweep-memory', args: ['npm', '--prefix', 'backend', 'run', 'memory:check'], ready: backend },
    ].map((task, index) => ({ ...task, index }));
    await runPool(stageTwo, {
      concurrency: 4,
      execute: task => runEngineTask(task),
    });
    for (const suite of suiteDefinitions) {
      if (!suiteReady(suite, frontend, backend) || (suite.needsDatabase && !dbReady)) record(notRun(suite.name));
    }
    await runSuitePool(suiteDefinitions.filter(suite => suiteReady(suite, frontend, backend) && (!suite.needsDatabase || dbReady)));
  }

  const rows = stepOrder.map(name => {
    const result = results.get(name);
    return result ? rowOf(result) : notRun(name);
  });
  const summary = '\n| Isolated check | Status | Time (ms) |\n|---|---|---:|\n'
    + rows.map(row => `| ${row.name} | ${row.status} | ${row.ms} |`).join('\n') + '\n';
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  if (rows.some(row => row.status !== 'passed')) process.exitCode = 1;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { stopChildren(); process.exit(signal === 'SIGINT' ? 130 : 143); });
}

main().catch(error => {
  console.error(error.message);
  stopChildren();
  process.exitCode = 1;
});
