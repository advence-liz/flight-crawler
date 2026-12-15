const { spawn } = require('node:child_process');
const { stepStatus } = require('../frontend/scripts/regression-coverage.cjs');

const activeChildren = new Set();

function signalTree(child, signal) {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

function stopChildren() {
  for (const child of activeChildren) signalTree(child, 'SIGKILL');
  activeChildren.clear();
}

function runStep(name, args, { cwd, env, timeout = 180_000 } = {}) {
  const started = performance.now();
  return new Promise(resolve => {
    const child = spawn(args[0], args.slice(1), {
      cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let error;
    let timedOut = false;
    let settled = false;
    let killTimer;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      activeChildren.delete(child);
      if (timedOut && !error) error = Object.assign(new Error(`Timed out after ${timeout}ms`), { code: 'ETIMEDOUT' });
      const status = stepStatus({ status: code, signal, error });
      resolve({ name, code, signal, error, stdout, stderr, ms: Math.round(performance.now() - started), status });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signalTree(child, 'SIGTERM');
      killTimer = setTimeout(() => signalTree(child, 'SIGKILL'), 3_000);
      killTimer.unref();
    }, timeout);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', spawnError => {
      error = spawnError;
      if (!child.pid) finish(null, null);
    });
    child.once('close', (code, signal) => finish(code, signal));
  });
}

function printResult(result) {
  if (result.stdout) process.stdout.write(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`);
  if (result.stderr) process.stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
  if (result.error) console.error(`${result.name}: ${result.error.code ?? 'spawn failed'}`);
  else if (result.status !== 'passed') console.error(`${result.name}: exited with ${result.code ?? result.signal ?? 'unknown status'}`);
}

/**
 * Run tasks with bounded concurrency. Tasks sharing a non-null `group` never overlap each other,
 * while still allowing unrelated tasks to run alongside the group. Results keep input order.
 */
function runPool(tasks, { concurrency = 1, execute }) {
  if (!tasks.length) return Promise.resolve([]);
  const size = tasks.reduce((max, task, position) => Math.max(max, (typeof task.index === 'number' ? task.index : position) + 1), 0);
  const results = new Array(size);
  const queue = tasks.map((task, position) => ({ task, position }));
  const groups = new Set();
  let running = 0;
  let completed = 0;
  return new Promise((resolve, reject) => {
    let rejected = false;
    const start = () => {
      if (rejected) return;
      while (running < concurrency) {
        const position = queue.findIndex(entry => !entry.task.group || !groups.has(entry.task.group));
        if (position < 0) break;
        const [entry] = queue.splice(position, 1);
        const { task } = entry;
        if (task.group) groups.add(task.group);
        running++;
        Promise.resolve()
          .then(() => execute(task))
          .then(result => {
            const slot = typeof task.index === 'number' ? task.index : entry.position;
            results[slot] = result;
            running--;
            completed++;
            if (task.group) groups.delete(task.group);
            start();
            if (completed === tasks.length) resolve(results);
          }, error => {
            rejected = true;
            reject(error);
          });
      }
    };
    start();
  });
}

module.exports = { runStep, runPool, printResult, stopChildren };
