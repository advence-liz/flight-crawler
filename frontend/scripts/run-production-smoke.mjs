import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { verifyOAuthStart } from './regression-production-auth.mjs';

const site = 'https://flight-crawler-frontend.onrender.com';
const mcp = 'https://flight-crawler.onrender.com/api/mcp';
const report = [];
async function request(url, options = {}, expected = 200) {
  const res = await fetch(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  assert.equal(res.status, expected, `${new URL(url).pathname}: HTTP ${res.status}, expected ${expected}`);
  return res;
}
const get = async (path, status = 200) => (await request(site + path, {}, status)).json();
async function check(name, run) {
  const start = performance.now();
  try {
    const summary = await run();
    report.push({ name, status: 'passed', ms: Math.round(performance.now() - start), summary });
  } catch (error) {
    report.push({ name, status: 'failed', ms: Math.round(performance.now() - start), summary: error.message });
  }
}
const skip = (name, summary) => report.push({ name, status: 'not_run', ms: 0, summary });

await check('frontend-entry', async () => {
  const page = await request(site);
  assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
  const entry = /src="(\/assets\/index-[^"\s]+\.js)"/.exec(await page.text())?.[1];
  assert(entry, 'frontend entry missing');
  const asset = await request(site + entry);
  assert.match(asset.headers.get('content-type') ?? '', /javascript/);
  return `${entry} HTTP 200`;
});
await check('same-origin-api-and-guest', async () => {
  const options = await get('/api/account/status');
  assert.equal(typeof options.github, 'boolean');
  assert.equal((await get('/api/account', 401)).statusCode, 401);
  assert.equal((await get('/api/routes/ai-trip/conversation', 401)).statusCode, 401);
  assert.equal((await get('/api/admin/ai-settings', 401)).statusCode, 401);
  const assistant = await get('/api/routes/ai-trip/status');
  assert.equal(typeof assistant.chatEnabled, 'boolean');
  return `guest endpoints denied; assistant ${assistant.chatEnabled ? 'enabled' : 'disabled'}`;
});
await check('flight-snapshot', async () => {
  const fresh = await get('/api/flights/data-freshness');
  assert(fresh.total > 0, 'empty flight snapshot');
  const age = Date.now() - Date.parse(fresh.crawledAt);
  assert(age >= -300_000 && age <= 48 * 3600_000, 'flight snapshot exceeds 48h regression threshold');
  return `${fresh.total} flights, ${Math.round(age / 3600_000)}h old`;
});
await check('flight-query-and-round-trip', async () => {
  const cities = await get('/api/flights/cities');
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  assert(cities.maxDate > today, 'flight snapshot has no future dates');
  const end = new Date(Date.parse(today) + 7 * 86_400_000).toISOString().slice(0, 10);
  const params = new URLSearchParams({ origin: '上海浦东', startDate: today, endDate: end, includeReturn: 'true' });
  const destinations = await get(`/api/flights/destinations?${params}`);
  const candidate = destinations.destinations.find(d => d.hasReturn && d.flightCount > 0 && d.returnFlightCount > 0);
  assert(candidate, 'no eligible test route in current snapshot');
  params.set('destination', candidate.destination);
  const result = await get(`/api/flights/round-trip?${params}`);
  assert(result.outboundFlights.length && result.returnFlights.length, 'round-trip details missing a direction');
  return `${result.outboundFlights.length} outbound / ${result.returnFlights.length} return`;
});
await check('mcp-guest-denied', async () => {
  const reply = await request(mcp, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }, 401);
  assert.equal((await reply.json()).id, 1);
  return 'unsigned request rejected';
});
await check('oauth-production-entry', () => verifyOAuthStart());
skip('mcp-authorized-tools', 'Requires a dedicated flight MCP fixture token; isolated MCP tests still run.');
skip('assistant-real-model', 'Run the separate OIDC Trip regression workflow; this probe never spends model quota.');
skip('oauth-real-provider', 'Manual real-provider login after auth integration/config changes; callback/session automation runs in isolated CI.');

const table = '\n| Production check | Status | Time (ms) | Evidence |\n|---|---|---:|---|\n' + report.map(row =>
  `| ${row.name} | ${row.status} | ${row.ms} | ${row.summary.replace(/[\r\n|]/g, ' ')} |`).join('\n') + '\n';
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table);
if (report.some(row => row.status === 'failed')) process.exitCode = 1;
