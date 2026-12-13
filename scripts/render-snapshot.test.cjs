const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { safeEnv } = require('./project.cjs');
const script = readFileSync(resolve(__dirname, '../render-build.sh'), 'utf8');

function build({ gitFailure = false, gateFailure = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'flight-render-snapshot-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin); mkdirSync(join(root, 'backend/data'), { recursive: true });
    writeFileSync(join(root, 'backend/data/flight-crawler.db'), 'old snapshot');
    writeFileSync(join(root, 'build.sh'), script);
    // Controlled shell fixtures: no dependency installation, external Git, models, credentials or real deployment.
    writeFileSync(join(bin, 'npm'), '#!/bin/bash\nexit 0\n', { mode: 0o700 });
    writeFileSync(join(bin, 'git'), '#!/bin/bash\n[ "$FAKE_GIT_FAILURE" = 1 ] && exit 1\ntarget="${@: -1}"\nmkdir -p "$target/backend/data"\nprintf "new snapshot" > "$target/backend/data/flight-crawler.db"\n', { mode: 0o700 });
    writeFileSync(join(bin, 'node'), '#!/bin/bash\n[ "$1" = "-" ] && exec "$REAL_NODE" "$@"\necho SNAPSHOT_GATE_CHECK\n[ "$FAKE_GATE_FAILURE" = 1 ] && exit 1\nexit 0\n', { mode: 0o700 });
    const result = spawnSync('/bin/bash', ['build.sh'], { cwd: root, encoding: 'utf8', timeout: 10000,
      env: { ...safeEnv(), PATH: `${bin}:${process.env.PATH}`, REAL_NODE: process.execPath, FAKE_GIT_FAILURE: Number(gitFailure).toString(), FAKE_GATE_FAILURE: Number(gateFailure).toString() } });
    return { status: result.status, output: result.stdout + result.stderr, database: readFileSync(join(root, 'backend/data/flight-crawler.db'), 'utf8') };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('Render fails closed instead of deploying main snapshot when data transport fails', () => {
  const result = build({ gitFailure: true });
  assert.notEqual(result.status, 0);
  assert.equal(result.database, 'old snapshot');
});
test('Render refuses an invalid downloaded snapshot before replacing the build database', () => {
  const result = build({ gateFailure: true });
  assert.notEqual(result.status, 0);
  assert.equal(result.database, 'old snapshot');
});
test('Render validates the downloaded closed snapshot before embedding it', () => {
  const result = build();
  assert.equal(result.status, 0);
  assert.equal(result.database, 'new snapshot');
  assert(result.output.indexOf('SNAPSHOT_GATE_CHECK') >= 0);
  assert(result.output.indexOf('SNAPSHOT_GATE_CHECK') < result.output.indexOf('已使用'));
});
