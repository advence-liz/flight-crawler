const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { buildDocsSite, rewriteHref } = require('./build-docs-site.cjs');

const root = resolve(__dirname, '..');
const docsOptions = {
  rootDir: root,
  docsDir: resolve(root, 'docs'),
  repository: 'advence-liz/flight-crawler',
  branch: 'main',
  htmlFiles: new Map([['INDEX.html', 'index.html'], ['TRIP_DATA_MODEL.html', 'TRIP_DATA_MODEL.html']]),
};

test('docs site link rewriting keeps pages local and sends repository paths to GitHub', () => {
  assert.equal(rewriteHref('INDEX.html', docsOptions), 'index.html');
  assert.equal(rewriteHref('TRIP_DATA_MODEL.html#er', docsOptions), 'TRIP_DATA_MODEL.html#er');
  assert.equal(rewriteHref('QUICK_START.md', docsOptions), 'https://github.com/advence-liz/flight-crawler/blob/main/docs/QUICK_START.md');
  assert.equal(rewriteHref('../README.md', docsOptions), 'https://github.com/advence-liz/flight-crawler/blob/main/README.md');
  assert.equal(rewriteHref('../.claude/skills/', docsOptions), 'https://github.com/advence-liz/flight-crawler/tree/main/.claude/skills');
  assert.equal(rewriteHref('#core', docsOptions), '#core');
  assert.equal(rewriteHref('https://example.com/x', docsOptions), 'https://example.com/x');
  assert.throws(() => rewriteHref('../../outside.md', docsOptions), /escapes the repository/);
});

test('docs site build emits a self-contained GitHub Pages bundle', () => {
  const out = mkdtempSync(join(tmpdir(), 'flight-docs-site-'));
  try {
    const result = buildDocsSite({ outDir: out, repository: 'advence-liz/flight-crawler', branch: 'main' });
    assert.equal(result.outDir, out);
    const files = readdirSync(out);
    assert(files.includes('index.html'), 'INDEX.html must be published as the site root');
    assert(!files.includes('INDEX.html'), 'The uppercase entry must not remain');
    for (const name of ['TRIP_DATA_MODEL.html', 'TRIP_FULL_CHAIN.html', 'TRIP_SHORT_TERM_MEMORY_CHECKPOINT.html', 'TRIP_SSE_LOCK_MECHANISMS.html']) {
      assert(files.includes(name), `Missing core page ${name}`);
    }
    const index = readFileSync(join(out, 'index.html'), 'utf8');
    assert(index.includes('href="TRIP_DATA_MODEL.html"'));
    assert(!index.includes('href="INDEX.html"'));
    assert(index.includes('https://github.com/advence-liz/flight-crawler/blob/main/docs/QUICK_START.md'));
    assert(index.includes('https://github.com/advence-liz/flight-crawler/blob/main/README.md'));
    assert(index.includes('https://github.com/advence-liz/flight-crawler/tree/main/.claude/skills'));
    for (const file of files.filter(name => name.endsWith('.html'))) {
      const html = readFileSync(join(out, file), 'utf8');
      for (const [, href] of html.matchAll(/href="([^"]*)"/g)) {
        if (/^(?:#|[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
        const target = href.split('#')[0];
        assert(existsSync(join(out, target)), `Broken local link in ${file}: ${href}`);
      }
    }
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('Pages workflow publishes the documentation site with least privilege', () => {
  const workflow = readFileSync(resolve(root, '.github/workflows/pages.yml'), 'utf8');
  assert.match(workflow, /^\s*contents:\s*read\s*$/m);
  assert.match(workflow, /^\s*pages:\s*write\s*$/m);
  assert.match(workflow, /^\s*id-token:\s*write\s*$/m);
  assert.match(workflow, /actions\/configure-pages@/);
  assert.match(workflow, /node scripts\/build-docs-site\.cjs/);
  assert.match(workflow, /actions\/upload-pages-artifact@/);
  assert.match(workflow, /path:\s*dist\/docs-site/);
  assert.match(workflow, /actions\/deploy-pages@/);
  assert.match(workflow, /name:\s*github-pages/);
  assert.doesNotMatch(workflow, /pull_request_target/);
});

test('documentation site scripts are registered', () => {
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['docs:build'], 'node scripts/build-docs-site.cjs');
  assert.equal(pkg.scripts['docs:preview'], 'node scripts/build-docs-site.cjs --preview');
  assert(pkg.scripts['test:contracts'].includes('scripts/docs-site.test.cjs'));
});
