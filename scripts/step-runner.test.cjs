const test = require('node:test');
const assert = require('node:assert/strict');
const { runPool, runStep } = require('./step-runner.cjs');

test('runPool bounds concurrency, serializes shared groups and preserves input order', async () => {
  let active = 0;
  let peak = 0;
  let sharedActive = false;
  const order = [];
  const tasks = [
    { index: 0, name: 'a', group: 'shared-pg' },
    { index: 1, name: 'b' },
    { index: 2, name: 'c', group: 'shared-pg' },
    { index: 3, name: 'd' },
  ];
  const results = await runPool(tasks, {
    concurrency: 3,
    execute: async task => {
      active++;
      peak = Math.max(peak, active);
      if (task.group === 'shared-pg') {
        assert.equal(sharedActive, false, 'shared database group overlapped');
        sharedActive = true;
      }
      order.push(`start:${task.name}`);
      await new Promise(resolve => setTimeout(resolve, 20));
      order.push(`end:${task.name}`);
      if (task.group === 'shared-pg') sharedActive = false;
      active--;
      return { name: task.name, status: 'passed', ms: 20 };
    },
  });
  assert.ok(peak <= 3);
  assert.deepEqual(results.map(result => result.name), ['a', 'b', 'c', 'd']);
  const firstSharedEnd = order.indexOf('end:a');
  const secondSharedStart = order.indexOf('start:c');
  assert.ok(firstSharedEnd < secondSharedStart);
});

test('runStep reports exit codes, spawn failures and timeouts as failures', async () => {
  const ok = await runStep('ok', [process.execPath, '-e', 'console.log("fixture ok")'], { cwd: process.cwd(), env: process.env, timeout: 5000 });
  assert.equal(ok.status, 'passed');
  assert.match(ok.stdout, /fixture ok/);
  const bad = await runStep('bad', [process.execPath, '-e', 'console.error("fixture bad"); process.exit(2)'], { cwd: process.cwd(), env: process.env, timeout: 5000 });
  assert.equal(bad.status, 'failed');
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /fixture bad/);
  const missing = await runStep('missing', ['synthetic-command-that-does-not-exist'], { cwd: process.cwd(), env: process.env, timeout: 5000 });
  assert.equal(missing.status, 'failed');
  assert.equal(missing.error.code, 'ENOENT');
  const timedOut = await runStep('timeout', [process.execPath, '-e', 'setTimeout(() => {}, 5000)'], { cwd: process.cwd(), env: process.env, timeout: 100 });
  assert.equal(timedOut.status, 'failed');
  assert.equal(timedOut.error.code, 'ETIMEDOUT');
});
