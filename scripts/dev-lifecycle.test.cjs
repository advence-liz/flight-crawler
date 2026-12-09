const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { resolve, delimiter } = require('node:path');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, copyFileSync, existsSync, rmSync, watch } = require('node:fs');
const { tmpdir } = require('node:os');
const { safeEnv } = require('./project.cjs');
const entry = resolve(__dirname, 'project.cjs');

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(done => server.close(done));
  return port;
}
const reachable = port => fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1000) }).then(() => true).catch(() => false);

test('real watch development uses a disposable snapshot and SIGINT releases both servers', { timeout: 120000 }, async () => {
  const backend = await freePort();
  const frontend = await freePort();
  const app = spawn(process.execPath, [entry, 'dev', '--temporary', '--frontend-port', String(frontend), '--backend-port', String(backend)],
    { env: safeEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = once(app, 'exit');
  let output = '';
  let timer;
  try {
    await new Promise((done, reject) => {
      timer = setTimeout(() => reject(Error('Development readiness timeout')), 110000);
      app.stdout.on('data', chunk => { output += chunk; if (output.includes('Local development ready:')) done(); });
      app.stderr.on('data', chunk => { output += chunk; });
      app.once('exit', code => reject(Error(`Early development exit ${code}: ${output}`)));
    });
    clearTimeout(timer);
    assert(output.includes(`http://127.0.0.1:${frontend}`));
    const runtime = output.match(/runtime: (.+?); crawler/)[1];
    assert.match(runtime, /[/\\]smoke-[a-f0-9]+$/);
    assert(existsSync(resolve(runtime, 'flights.db')));
    assert.equal((await fetch(`http://127.0.0.1:${frontend}/api/health`).then(reply => reply.json())).status, 'ok');
    app.kill('SIGINT');
    assert.equal((await ended)[0], 130, output);
    assert.equal(await reachable(frontend), false);
    assert.equal(await reachable(backend), false);
    assert.equal(existsSync(runtime), false);
  } finally {
    clearTimeout(timer);
    if (app.exitCode === null) { app.kill('SIGTERM'); await ended; }
  }
});

for (const failedServer of ['Backend', 'Frontend']) test(`a ${failedServer.toLowerCase()} that exits before readiness fails promptly and cleans its temporary snapshot`, { timeout: 15000 }, async () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'flight-startup-failure-'));
  for (const path of ['scripts', 'backend/data', 'backend/node_modules/@nestjs/cli/bin', 'frontend/node_modules/vite/bin']) mkdirSync(resolve(directory, path), { recursive: true });
  copyFileSync(entry, resolve(directory, 'scripts/project.cjs'));
  writeFileSync(resolve(directory, 'backend/data/flight-crawler.db'), 'synthetic snapshot');
  writeFileSync(resolve(directory, 'backend/node_modules/@nestjs/cli/bin/nest.js'), failedServer === 'Backend'
    ? 'process.exit(23);' : "require('node:http').createServer((_, response) => response.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');");
  writeFileSync(resolve(directory, 'frontend/node_modules/vite/bin/vite.js'), 'process.exit(23);');
  const backend = await freePort();
  const frontend = await freePort();
  const app = spawn(process.execPath, [resolve(directory, 'scripts/project.cjs'), 'dev', '--temporary', '--backend-port', String(backend), '--frontend-port', String(frontend)],
    { env: safeEnv(), stdio: ['ignore', 'ignore', 'pipe'] });
  const ended = once(app, 'exit');
  let output = '';
  app.stderr.on('data', chunk => { output += chunk; });
  let timer;
  try {
    await Promise.race([ended, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Early backend exit did not fail promptly')), 5000); })]);
    assert.equal(app.exitCode, 1);
    assert.match(output, new RegExp(`${failedServer} exited before readiness`));
    assert.deepEqual(readdirSync(resolve(directory, '.local')), []);
    assert.equal(await reachable(backend), false);
    assert.equal(await reachable(frontend), false);
  } finally {
    clearTimeout(timer);
    if (app.exitCode === null) { app.kill('SIGTERM'); await ended; }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('SIGINT during container startup waits for acknowledgement and removes the named fixture', { timeout: 10000 }, async () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'flight-docker-lifecycle-'));
  const bin = resolve(directory, 'bin');
  mkdirSync(bin);
  const created = resolve(directory, 'created');
  const removed = resolve(directory, 'removed');
  writeFileSync(resolve(bin, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('context')) console.log('unix:///synthetic-fixture.sock');
else if (args.includes('run')) {
  fs.writeFileSync(${JSON.stringify(created + '.pending')}, args[args.indexOf('--name') + 1] || 'unnamed');
  fs.renameSync(${JSON.stringify(created + '.pending')}, ${JSON.stringify(created)});
  setTimeout(() => console.log('synthetic-container-id'), 500);
} else if (args.includes('rm')) fs.writeFileSync(${JSON.stringify(removed)}, JSON.stringify(args));
else if (args.includes('port')) console.log('127.0.0.1:1');
`, { mode: 0o700 });
  let timer;
  let watcher;
  const creation = new Promise((done, reject) => {
    watcher = watch(directory, (_, file) => { if (String(file) === 'created') done(); });
    timer = setTimeout(() => reject(Error('Container fixture did not start')), 5000);
  });
  const app = spawn(process.execPath, [entry, 'test'], { env: { ...safeEnv(), PATH: bin + delimiter + process.env.PATH }, stdio: 'ignore' });
  const ended = once(app, 'exit');
  try {
    await creation;
    const name = readFileSync(created, 'utf8');
    assert.match(name, /^flight-regression-[a-f0-9]+$/);
    app.kill('SIGINT');
    assert.equal((await ended)[0], 130);
    assert(JSON.parse(readFileSync(removed, 'utf8')).includes(name));
  } finally {
    clearTimeout(timer);
    watcher.close();
    if (app.exitCode === null) { app.kill('SIGTERM'); await ended; }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an occupied frontend port is preserved and no backend is left running', { timeout: 10000 }, async () => {
  const backend = await freePort();
  const busy = createServer();
  busy.listen(0, '127.0.0.1');
  await once(busy, 'listening');
  try {
    const app = spawn(process.execPath, [entry, 'dev', '--frontend-port', String(busy.address().port), '--backend-port', String(backend)],
      { env: safeEnv(), stdio: 'ignore' });
    assert.equal((await once(app, 'exit'))[0], 1);
    assert.equal(busy.listening, true);
    assert.equal(await reachable(backend), false);
  } finally { await new Promise(done => busy.close(done)); }
});
