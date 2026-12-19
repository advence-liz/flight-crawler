import { execFile } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const repo = 'advence-liz/flight-crawler';
const runLink = id => `https://github.com/${repo}/actions/runs/${id}`;
const crawlStep = '爬取并立即独立审计（仅 origin 内部两次尝试，不重跑整轮）';
const publication = '最终覆盖门禁并发布 db 和首页快照到 data 分支';
const deploy = '触发 Render 重新构建部署';
const exec = promisify(execFile);
const row = (name, status, evidence) => ({ name, status, evidence });
const time = value => typeof value === 'string' ? Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`) : NaN;

export const DEFAULT_MAX_SNAPSHOT_AGE_HOURS = 36;

/** Detect a long-running lack of newly published snapshots even when the last publish itself succeeded. */
export function snapshotFreshnessRow(commitDate, served, {
  now = Date.now(),
  maxAgeHours = Number(process.env.SNAPSHOT_MAX_AGE_HOURS) || DEFAULT_MAX_SNAPSHOT_AGE_HOURS,
} = {}) {
  const published = time(commitDate);
  const crawled = time(served?.crawledAt);
  const limitMs = maxAgeHours * 3600_000;
  const age = now - published;
  const stale = !Number.isFinite(published) || !Number.isFinite(crawled)
    || age > limitMs || now - crawled > limitMs;
  const ageLabel = Number.isFinite(age) ? `${Math.round(age / 60000)}min` : 'unknown';
  return row('snapshot-freshness', stale ? 'failed' : 'passed',
    `last data publish ${ageLabel} ago; limit ${maxAgeHours}h (SNAPSHOT_MAX_AGE_HOURS)`);
}

export function auditRows(run, commitDate, source, served) {
  const stages = run?.steps ?? [];
  const crawl = stages.find(step => step.name === crawlStep);
  const publish = stages.find(step => step.name === publication);
  const render = stages.find(step => step.name === deploy);
  const done = run?.status === 'completed';
  const end = time(publish?.completed_at);
  const start = time(publish?.started_at);
  const commit = time(commitDate);
  const associated = commit >= (Number.isFinite(start) ? start - 1000 : end - 120_000) && commit <= end + 1000;
  const servedMatches = Number.isSafeInteger(source.total) && source.total > 0 && source.total === served.total
    && Number.isFinite(time(source.crawledAt)) && time(source.crawledAt) === time(served.crawledAt);
  const stage = (name, step) => row(name, !done || step?.conclusion === 'skipped' ? 'not_run'
    : step?.conclusion === 'success' ? 'passed' : 'failed', `${step?.name ?? name}: ${step?.conclusion ?? 'no completed step'}`);
  const crawler = !done ? row('crawler', 'not_run', `latest run ${run?.status ?? 'missing'}`)
    : stage('crawler', crawl);
  const data = stage('data-publish', publish);
  if (data.status === 'passed' && !associated) {
    data.status = 'failed';
    data.evidence = 'current data HEAD timestamp does not match the latest publish step';
  }
  return [crawler, data, stage('render-trigger', render), row('served-snapshot', servedMatches ? 'passed' : 'failed',
    `data ${source.total} @ ${source.crawledAt}; production ${served.total} @ ${served.crawledAt}`)];
}

async function get(url, headers) {
  const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${new URL(url).pathname}: HTTP ${res.status}`);
  return res;
}

async function audit() {
  const api = path => get(`https://api.github.com/repos/${repo}/${path}`, process.env.GITHUB_TOKEN
    ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : undefined).then(response => response.json());
  const [head, { workflow_runs: runs }, served] = await Promise.all([
    api('commits/data'), api('actions/workflows/daily-crawl.yml/runs?branch=main&per_page=1'),
    get('https://flight-crawler-frontend.onrender.com/api/flights/data-freshness').then(response => response.json()),
  ]);
  const run = runs[0];
  if (!Number.isSafeInteger(run?.id) || !/^[0-9a-f]{40}$/.test(head.sha)) throw new Error('Missing GitHub provenance');
  const [{ jobs }, snapshot] = await Promise.all([
    api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`),
    get(`https://raw.githubusercontent.com/${repo}/${head.sha}/backend/data/flight-crawler.db`),
  ]);
  const chunks = [];
  let length = 0;
  for await (const chunk of snapshot.body) {
    length += chunk.length;
    if (length > 50 * 1024 * 1024) throw new Error('Published SQLite exceeds audit size limit');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.subarray(0, 16).toString() !== 'SQLite format 3\0') throw new Error('Published file is not SQLite');
  const dir = mkdtempSync(join(tmpdir(), 'flight-snapshot-audit-'));
  let source;
  try {
    const path = join(dir, 'snapshot.db');
    writeFileSync(path, bytes);
    const { stdout } = await exec('sqlite3', ['-readonly', '-json', `file:${path}?immutable=1`,
      'SELECT COUNT(*) AS total, MAX(crawledAt) AS crawledAt FROM flights;'], { timeout: 5000, maxBuffer: 8192 });
    [source] = JSON.parse(stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const rows = [
    ...auditRows({ ...run, steps: jobs.find(job => job.name === 'crawl-and-publish')?.steps }, head.commit.committer.date, source, served),
    snapshotFreshnessRow(head.commit.committer.date, served),
  ];
  const summary = `\nCrawler: ${runLink(run.id)} · data SHA: \`${head.sha}\`\n\n| Stage | Status | Evidence |\n|---|---|---|\n`
    + rows.map(({ name, status, evidence }) => `| ${name} | ${status} | ${evidence.replace(/[\r\n|]/g, ' ')} |`).join('\n') + '\n';
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  if (rows.some(check => check.status !== 'passed')) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  audit().catch(error => { console.error(`Snapshot audit unavailable: ${error.message}`); process.exitCode = 1; });
}
