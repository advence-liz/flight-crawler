const test = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { resolve, relative, matchesGlob } = require('node:path');

const root = resolve(__dirname, '../..');
const backend = resolve(root, 'backend');
const postgresSpecs = require('../jest.postgres-specs.cjs');

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = resolve(directory, entry.name);
    return entry.isDirectory() ? walk(full) : full.endsWith('.spec.ts') ? [full] : [];
  });
}

test('PostgreSQL spec list matches every backend spec that reads the regression database', () => {
  const specs = walk(resolve(backend, 'src'));
  const databaseSpecs = specs.filter(file => {
    const text = readFileSync(file, 'utf8');
    return text.includes('TEST_TRIP_AI_DATABASE_URL') || text.includes('flight_regression_test');
  }).map(file => relative(resolve(backend, 'src'), file).split('\\').join('/')).sort();
  assert.deepEqual(databaseSpecs, [...postgresSpecs].sort());
  assert.deepEqual([...new Set(postgresSpecs)].sort(), [...postgresSpecs].sort());
  assert.ok(postgresSpecs.every(file => specs.some(spec => relative(resolve(backend, 'src'), spec).split('\\').join('/') === file)));
});

test('local unit config excludes browser and PostgreSQL specs', () => {
  const local = require('../jest.local.config.js');
  const unit = require('../jest.unit.config.js');
  const specs = walk(resolve(backend, 'src'));
  const browserSpecs = specs.filter(spec => spec.endsWith('.browser.spec.ts'));
  assert.ok(browserSpecs.length > 0);
  assert.deepEqual(local.testPathIgnorePatterns.slice(0, unit.testPathIgnorePatterns.length), unit.testPathIgnorePatterns);
  assert.equal(local.testPathIgnorePatterns.length, unit.testPathIgnorePatterns.length + 1);
  for (const spec of specs) {
    const rel = relative(resolve(backend, 'src'), spec).split('\\').join('/');
    const excluded = local.testPathIgnorePatterns.some(pattern => new RegExp(pattern).test(spec));
    assert.equal(excluded, postgresSpecs.includes(rel) || rel.endsWith('.browser.spec.ts'), `local ignore mismatch: ${rel}`);
  }
  assert.equal(local.maxWorkers, unit.maxWorkers);
  assert.equal(local.testEnvironment, unit.testEnvironment);
});

test('parallel unit config excludes exactly the serial PostgreSQL specs', () => {
  const unit = require('../jest.unit.config.js');
  const postgres = require('../jest.postgres.config.js');
  const specs = walk(resolve(backend, 'src'));
  assert.ok(specs.length > postgresSpecs.length);
  for (const spec of specs) {
    const rel = relative(resolve(backend, 'src'), spec).split('\\').join('/');
    const isPostgres = postgresSpecs.includes(rel);
    assert.equal(unit.testPathIgnorePatterns.some(pattern => new RegExp(pattern).test(spec)), isPostgres, `unit ignore mismatch: ${rel}`);
    assert.equal(postgres.testMatch.some(pattern => matchesGlob(`backend/src/${rel}`, pattern)), isPostgres, `postgres match mismatch: ${rel}`);
  }
  assert.equal(postgres.maxWorkers, 1);
  assert.ok(postgres.testTimeout >= 30_000, 'PostgreSQL specs run with a wider timeout');
  assert.ok(Number.isInteger(unit.maxWorkers) && unit.maxWorkers >= 1);
  const { unitWorkers } = require('../../scripts/test-workers.cjs');
  assert.equal(unit.maxWorkers, unitWorkers());
});
