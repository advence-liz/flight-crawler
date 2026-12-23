#!/usr/bin/env node
// Build the static documentation site published to GitHub Pages.
// The core docs are self-contained HTML; Markdown and repository paths that
// would escape docs/ are linked back to GitHub instead of being copied.
const { createServer } = require('node:http');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { relative, resolve, sep } = require('node:path');

const root = resolve(__dirname, '..');
const defaultOut = resolve(root, 'dist/docs-site');
const DEFAULT_BRANCH = 'main';

function detectRepository(cwd = root) {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  let remote;
  try {
    remote = execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { remote = ''; }
  const match = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (!match) throw new Error('Cannot determine the GitHub repository; set GITHUB_REPOSITORY');
  return match[1];
}

function posixPath(value) {
  return value.split(sep).join('/');
}

function rewriteHref(value, options) {
  if (!value || value.startsWith('#') || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) return value;
  const index = value.indexOf('#');
  const path = index === -1 ? value : value.slice(0, index);
  const hash = index === -1 ? '' : value.slice(index);
  if (!path) return value;

  // Pages inside docs/ are emitted flat; everything else (Markdown, skills, README)
  // stays authoritative in the GitHub repository.
  const local = options.htmlFiles.get(path);
  if (local) return local + hash;

  const absolute = resolve(options.docsDir, path);
  const repoPath = posixPath(relative(options.rootDir, absolute));
  if (!repoPath || repoPath.startsWith('..')) throw new Error(`Docs link escapes the repository: ${value}`);
  const isDirectory = path.endsWith('/') || (existsSync(absolute) && statSync(absolute).isDirectory());
  const kind = isDirectory ? 'tree' : 'blob';
  return `https://github.com/${options.repository}/${kind}/${options.branch}/${repoPath}${hash}`;
}

function rewriteHtml(html, options) {
  return html.replace(/href="([^"]*)"/g, (match, value) => `href="${rewriteHref(value, options)}"`);
}

function buildDocsSite({ outDir = defaultOut, repository = detectRepository(), branch = DEFAULT_BRANCH } = {}) {
  const docsDir = resolve(root, 'docs');
  const htmlNames = readdirSync(docsDir).filter(name => name.endsWith('.html')).sort();
  if (!htmlNames.includes('INDEX.html')) throw new Error('docs/INDEX.html is the documentation entry and must exist');
  const htmlFiles = new Map(htmlNames.map(name => [name, name === 'INDEX.html' ? 'index.html' : name]));
  const options = { rootDir: root, docsDir, repository, branch, htmlFiles };

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const name of htmlNames) {
    const html = rewriteHtml(readFileSync(resolve(docsDir, name), 'utf8'), options);
    writeFileSync(resolve(outDir, htmlFiles.get(name)), html);
  }
  return { outDir, files: [...htmlFiles.values()].sort() };
}

function preview(directory, port = Number(process.env.DOCS_PORT) || 4173) {
  const types = { '.html': 'text/html; charset=utf-8', '.md': 'text/plain; charset=utf-8' };
  const server = createServer((request, response) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname); } catch { response.writeHead(400).end(); return; }
    const candidate = resolve(directory, `.${pathname.endsWith('/') ? `${pathname}index.html` : pathname}`);
    if (!candidate.startsWith(directory + sep) || !existsSync(candidate) || statSync(candidate).isDirectory()) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    const type = types[Object.keys(types).find(extension => candidate.endsWith(extension))] ?? 'application/octet-stream';
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(readFileSync(candidate));
  });
  server.listen(port, '127.0.0.1', () => console.log(`Documentation preview: http://127.0.0.1:${port}/`));
  return server;
}

if (require.main === module) {
  const { outDir, files } = buildDocsSite();
  console.log(`Built ${files.length} documentation pages in ${outDir}`);
  if (process.argv.includes('--preview')) preview(outDir);
}

module.exports = { buildDocsSite, rewriteHref, detectRepository };
