import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const site = 'https://flight-crawler-frontend.onrender.com';
const endpoint = 'https://flight-crawler.onrender.com/api/mcp';
const post = { method: 'POST', headers: { 'content-type': 'application/json' } };
const check = (condition, message) => { if (!condition) throw new Error(message); };
async function json(fetcher, label, url, options, preflight = false) {
  // Only OAuth entry probes are retryable: no model spend, login, or MCP quota is consumed.
  const attempts = preflight ? 2 : 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response;
    try { response = await fetcher(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(preflight ? 25_000 : 15_000) }); }
    catch {
      if (attempt < attempts) continue;
      throw new Error(`${label}: request failed after ${attempt} attempt(s)`);
    }
    if (attempt < attempts && [502, 503, 504].includes(response.status)) {
      await response.body?.cancel();
      continue;
    }
    check(response.status === 200, `${label}: HTTP ${response.status}`);
    return response.json().catch(() => { throw new Error(`${label}: expected JSON`); });
  }
}

export async function verifyMcp(token, fetcher = fetch, now = new Date()) {
  check(/^sxf_[a-f0-9]{64}$/.test(token ?? ''), 'Invalid or missing dedicated MCP fixture token');
  const date = offset => new Date(now.valueOf() + 8 * 3600_000 + offset * 86_400_000).toISOString().slice(0, 10);
  const args = { origin: '上海浦东', startDate: date(1), endDate: date(8) };
  const params = new URLSearchParams({ ...args, includeReturn: 'true' });
  const { destinations } = await json(fetcher, 'public route fixture', `${site}/api/flights/destinations?${params}`);
  const destination = destinations?.find(d => d.hasReturn && d.flightCount > 0 && d.returnFlightCount > 0)?.destination;
  check(destination, 'No round-trip candidate in the current public snapshot');
  let id = 0;
  async function rpc(method, params) {
    const requestId = ++id;
    const reply = await json(fetcher, method, endpoint, { ...post,
      headers: { ...post.headers, authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) });
    check(reply.jsonrpc === '2.0' && reply.id === requestId && reply.result && !reply.error && !reply.result.isError,
      `${method}: unsuccessful MCP reply`);
    return reply.result;
  }
  const { tools } = await rpc('tools/list');
  check(tools?.map(t => t.name).sort().join(',') === 'find_round_trips,search_flights', 'Unexpected production MCP tools');
  const flight = (await rpc('tools/call', { name: 'search_flights', arguments: { ...args, destination, limit: 1 } })).structuredContent;
  check(flight?.inventory === 'snapshot_not_live' && flight.coverage !== 'none' && flight.flights?.length === 1
    && typeof flight.flights[0].flightNo === 'string', 'Production MCP did not return a snapshot flight');
  const trips = (await rpc('tools/call', { name: 'find_round_trips', arguments: args })).structuredContent;
  check(trips?.inventory === 'snapshot_not_live' && trips.coverage !== 'none'
    && trips.trips?.some(t => t.outbound?.length > 0 && t.inbound?.length > 0), 'Production MCP did not return a round trip');
  return 'Listed both tools; single flight and round trip returned';
}

export async function verifyOAuthStart(fetcher = fetch) {
  const { url } = await json(fetcher, 'OAuth start', `${site}/api/auth/sign-in/social`, { ...post,
    headers: { ...post.headers, origin: site }, body: JSON.stringify({ provider: 'github',
      callbackURL: `${site}/#/account`, errorCallbackURL: `${site}/?login=error#/account` }) }, true);
  let target;
  try { target = new URL(url); } catch { throw new Error('OAuth start did not return an authorization URL'); }
  check(target.origin === 'https://github.com' && target.pathname === '/login/oauth/authorize'
    && !target.username && !target.password && target.searchParams.get('client_id') && target.searchParams.get('state'),
  'Unexpected GitHub authorization URL');
  check(target.searchParams.get('redirect_uri') === `${site}/api/auth/callback/github`, 'OAuth callback target differs from the production same-origin route');
  check(target.searchParams.get('response_type') === 'code' && target.searchParams.get('code_challenge_method') === 'S256'
    && target.searchParams.get('code_challenge'), 'OAuth authorization code flow requires PKCE S256');
  return 'GitHub authorization URL, PKCE S256 and same-origin callback target verified; authorization URL was not followed';
}

async function main() {
  const rows = [];
  async function run(name, fn) {
    try { rows.push([name, 'passed', await fn()]); }
    catch (error) { rows.push([name, 'failed', error.message]); }
  }
  if (process.argv[2] === 'mcp') {
    const token = process.env.FLIGHT_REGRESSION_MCP_TOKEN;
    if (token) await run('mcp-authorized-tools', () => verifyMcp(token));
    else rows.push(['mcp-authorized-tools', 'not_run', 'Dedicated fixture token is not configured']);
  } else if (process.argv[2] === 'oauth-start') {
    await run('oauth-start', () => verifyOAuthStart());
    rows.push(['oauth-real-provider-authorization', 'not_run', 'Manual real-provider login after auth integration/config changes; automated callback/session coverage runs in isolated CI']);
  } else throw new Error('Expected mcp or oauth-start');
  const summary = '\n| Check | Status | Evidence |\n|---|---|---|\n' + rows.map(([name, status, evidence]) =>
    `| ${name} | ${status} | ${evidence.replace(/[\r\n|]/g, ' ')} |`).join('\n') + '\n';
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  if (rows[0][1] !== 'passed') process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
