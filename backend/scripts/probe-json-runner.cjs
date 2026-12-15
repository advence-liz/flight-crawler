#!/usr/bin/env node
// Read-only upstream JSON probe for runner stability diagnostics. Never writes a database.
// Usage: node probe-json-runner.cjs [--count 16] [--concurrency 4] [--report file.json]
process.env.TZ = 'UTC';
require('reflect-metadata');
const { writeFileSync, appendFileSync } = require('node:fs');
const { resolve, join } = require('node:path');
const puppeteer = require('puppeteer');

const ORIGINS = [
  '北京首都', '上海浦东', '广州', '深圳', '成都天府', '海口', '厦门', '杭州',
  '重庆江北', '西安', '三亚', '昆明', '南京', '青岛', '武汉', '郑州',
];
const CARD_TYPES = ['666权益卡航班', '2666权益卡航班'];
const QUERY_DEADLINE_MS = 120000;

function usageError(message) {
  console.error(`probe-json-runner: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  let count = 16, concurrency = 4, reportFile = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--count') count = Number(argv[++i]);
    else if (arg === '--concurrency') concurrency = Number(argv[++i]);
    else if (arg === '--report') reportFile = resolve(argv[++i] || '');
    else usageError(`unknown argument: ${arg}`);
  }
  if (!Number.isSafeInteger(count) || count < 1 || count > 200) usageError('--count must be 1-200');
  if (![1, 2, 4].includes(concurrency)) usageError('--concurrency must be 1, 2 or 4');
  return { count, concurrency, reportFile };
}

function businessDates() {
  const tomorrow = new Date(Date.now() + 8 * 3600000 + 86400000).toISOString().slice(0, 10);
  const next = new Date(Date.parse(`${tomorrow}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  return [tomorrow, next];
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function errorSummary(error) {
  return {
    name: error?.name || 'Error',
    code: error?.code || null,
    message: String(error?.message || error).slice(0, 500),
  };
}

async function main() {
  const { count, concurrency, reportFile } = parseArgs(process.argv.slice(2));
  const { querySchedulePage } = require('../dist/modules/crawler/hnair-json.js');
  const { JsonQueryGate } = require('../dist/modules/crawler/json-query-gate.js');
  const dates = businessDates();
  const tasks = Array.from({ length: count }, (_, index) => ({
    index,
    origin: ORIGINS[index % ORIGINS.length],
    date: dates[Math.floor(index / ORIGINS.length) % dates.length],
  }));
  const startedAt = new Date().toISOString();
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    protocolTimeout: 180000,
  });
  const gate = new JsonQueryGate(550, 16, concurrency);
  const startedMs = performance.now();
  const results = [];
  try {
    // One bounded worker per gate slot reuses a warm page across queries, mirroring
    // production's date-task browser reuse without synthetic queue-full failures.
    const workerCount = Math.min(tasks.length, concurrency);
    let nextTask = 0;
    const worker = async () => {
      let context;
      let page;
      let session;
      const closeSession = async () => {
        const closing = context;
        context = undefined; page = undefined; session = undefined;
        if (!closing) return;
        let timer;
        try {
          await Promise.race([
            closing.close().catch(() => {}),
            new Promise(resolve => { timer = setTimeout(resolve, 1000); }),
          ]);
        } finally { clearTimeout(timer); }
      };
      try {
        while (true) {
          const index = nextTask++;
          if (index >= tasks.length) return;
          const task = tasks[index];
          const gateSignal = new AbortController().signal;
          const queryStart = performance.now();
          const result = { ...task, reusedPage: false };
          let failed = false;
          try {
            await gate.run(async () => {
              const operationStart = performance.now();
              const queryController = new AbortController();
              const queryTimer = setTimeout(() => queryController.abort(), QUERY_DEADLINE_MS);
              try {
                if (!page) {
                  context = await browser.createBrowserContext();
                  page = await context.newPage();
                  session = {};
                } else {
                  result.reusedPage = true;
                }
                const flights = await querySchedulePage(page, task.origin, task.date, CARD_TYPES, queryController.signal, session);
                result.ok = true;
                result.flightCount = flights.length;
              } catch (error) {
                failed = true;
                throw error;
              } finally {
                clearTimeout(queryTimer);
                result.opMs = Math.round(performance.now() - operationStart);
              }
            }, gateSignal);
          } catch (error) {
            result.ok = false;
            result.error = errorSummary(error);
          } finally {
            result.ms = Math.round(performance.now() - queryStart);
            if (failed || !result.ok) await closeSession();
            results.push(result);
          }
        }
      } finally {
        await closeSession();
      }
    };
    await Promise.all(Array.from({ length: workerCount }, worker));
  } finally {
    await browser.close().catch(() => {});
  }
  results.sort((a, b) => a.index - b.index);
  const elapsedMs = Math.round(performance.now() - startedMs);
  const success = results.filter(row => row.ok);
  const failed = results.filter(row => !row.ok);
  const failureCodes = {};
  for (const row of failed) {
    const key = `${row.error.name}:${row.error.code || row.error.message.slice(0, 80)}`;
    failureCodes[key] = (failureCodes[key] || 0) + 1;
  }
  const report = {
    version: 1,
    startedAt,
    count,
    concurrency,
    elapsedMs,
    success: success.length,
    failed: failed.length,
    successMs: {
      median: percentile(success.map(row => row.ms), 0.5),
      p95: percentile(success.map(row => row.ms), 0.95),
      max: success.length ? Math.max(...success.map(row => row.ms)) : null,
    },
    operationMs: {
      median: percentile(success.map(row => row.opMs ?? row.ms), 0.5),
      p95: percentile(success.map(row => row.opMs ?? row.ms), 0.95),
      max: success.length ? Math.max(...success.map(row => row.opMs ?? row.ms)) : null,
    },
    failureCodes,
    results,
  };
  const lines = [
    `${failed.length ? 'FAIL' : 'PASS'} json-runner-probe queries=${count} concurrency=${concurrency}`
      + ` success=${success.length} failed=${failed.length} elapsedMs=${elapsedMs}`,
    `successMs median=${report.successMs.median ?? 'n/a'} p95=${report.successMs.p95 ?? 'n/a'} max=${report.successMs.max ?? 'n/a'}`
      + ` operationMs=${report.operationMs.median ?? 'n/a'}/${report.operationMs.p95 ?? 'n/a'}/${report.operationMs.max ?? 'n/a'}`,
    `failureCodes=${JSON.stringify(failureCodes)}`,
    ...results.map(row => `${row.index}] ${row.origin} ${row.date} ${row.ok ? `ok flights=${row.flightCount}` : `FAIL ${row.error.name}/${row.error.code}: ${row.error.message}`} ms=${row.ms}${row.reusedPage ? ' reused' : ''}`),
  ];
  const text = lines.join('\n');
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### JSON runner probe\n\n\`\`\`text\n${text.replace(/`/g, "'").slice(0, 12000)}\n\`\`\`\n`);
  }
  if (reportFile) writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  if (failed.length) process.exitCode = 1;
}

main().catch(error => {
  console.error(`probe-json-runner failed: ${error?.stack || error}`);
  process.exitCode = 1;
});
