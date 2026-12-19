const { resolve } = require('node:path');
const { assertRuntime, safeEnv } = require('./project.cjs');
const { rootContractTests } = require('./affected.cjs');
const { regressionContractTests } = require('../frontend/scripts/regression-coverage.cjs');
const { runStep, runPool, printResult, stopChildren } = require('./step-runner.cjs');

const root = resolve(__dirname, '..');
const notice = [
  'Local fast checks: contracts + backend unit specs (no browser, PostgreSQL, build or startup smoke).',
  'This is not a full pass; run npm test before delivery.',
].join('\n');

function localEnv(source = process.env, { nodeEnv = 'test' } = {}) {
  const env = { ...safeEnv(source) };
  if (source.FLIGHT_UNIT_WORKERS !== undefined) env.FLIGHT_UNIT_WORKERS = source.FLIGHT_UNIT_WORKERS;
  // Keep bash nesting defined so workflow contract subprocesses do not re-run shell startup files.
  env.SHLVL = source.SHLVL ?? '1';
  Object.assign(env, {
    NODE_ENV: nodeEnv,
    DB_DATABASE: ':memory:',
    CRAWLER_ENABLED: 'false',
    FLIGHT_IGNORE_ENV_FILE: 'true',
    VITE_API_BASE_URL: '/api',
  });
  return env;
}

function localTasks() {
  return [
    {
      name: 'local-contracts',
      command: process.execPath,
      cwd: root,
      args: ['--test', ...rootContractTests, ...regressionContractTests],
      nodeEnv: 'test',
    },
    {
      name: 'local-backend-unit',
      command: process.execPath,
      cwd: resolve(root, 'backend'),
      args: ['--experimental-vm-modules', 'node_modules/jest/bin/jest.js', '--config', 'jest.local.config.js'],
      nodeEnv: 'test',
    },
  ];
}

async function main() {
  assertRuntime();
  const env = localEnv(process.env);
  console.log(notice);
  const tasks = localTasks().map((task, index) => ({ ...task, index }));
  const results = await runPool(tasks, {
    concurrency: 2,
    execute: task => runStep(task.name, [task.command, ...task.args], {
      cwd: task.cwd,
      env: { ...env, NODE_ENV: task.nodeEnv },
      timeout: 180_000,
    }).then(result => {
      printResult(result);
      return result;
    }),
  });
  const summary = '\n| Local fast check | Status | Time (ms) |\n|---|---|---:|\n'
    + results.map(result => `| ${result.name} | ${result.status} | ${result.ms} |`).join('\n') + '\n';
  console.log(summary);
  if (results.some(result => result.status !== 'passed')) process.exitCode = 1;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    stopChildren();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  });
}

module.exports = { localEnv, localTasks, notice };

if (require.main === module) main().catch(error => {
  console.error(error.message);
  stopChildren();
  process.exitCode = 1;
});
