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

test('cache sweep stays serial, shared and heap-capped (OOM guardrail)', () => {
  const pkg = require('../package.json');
  const startProd = pkg.scripts && pkg.scripts['start:prod'];
  assert.ok(startProd, 'package.json 缺少 start:prod 脚本');
  const heap = /--max-old-space-size=(\d+)/.exec(startProd);
  assert.ok(heap, `start:prod 必须带 --max-old-space-size 上限（当前：${startProd}）`);
  assert.ok(Number(heap[1]) <= 320, `start:prod 堆上限必须 <= 320MB（当前：${heap[1]}），否则 Render 512MB 会被 OOM`);

  const memoryCheck = pkg.scripts && pkg.scripts['memory:check'];
  assert.ok(memoryCheck && memoryCheck.includes('check-cache-sweep-memory.cjs'), 'memory:check 必须指向缓存刷新内存检查脚本');
  assert.doesNotThrow(() => readFileSync(resolve(backend, 'scripts/check-cache-sweep-memory.cjs'), 'utf8'), '内存检查脚本必须存在');

  const crawler = readFileSync(resolve(backend, 'src/modules/crawler/crawler.service.ts'), 'utf8');
  assert.ok(crawler.includes('destinationCacheRefreshRunning'), '缓存刷新去重锁字段缺失');
  assert.ok(crawler.includes('preloadedFlights: allFlights'), '缓存刷新必须跨城市共享同一次全量航班加载');
  const method = crawler.match(/async scheduledRefreshDestinationCache[\s\S]*?\n {2}\}/);
  assert.ok(method, '未找到 scheduledRefreshDestinationCache 方法');
  assert.ok(!/\bPromise\.all\b/.test(method[0]), '缓存刷新必须串行：Promise.all 会重新引入并发建图导致 OOM');

  assert.ok(crawler.includes('CRAWLER_CI_SOCKET'), '启动预热必须跳过 CI 爬取上下文');
  assert.ok(crawler.includes('BOOT_CACHE_WARMUP_DELAY_MS'), '启动预热必须可配置延迟');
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
