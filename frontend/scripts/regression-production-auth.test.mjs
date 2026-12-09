import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyMcp, verifyOAuthStart } from './regression-production-auth.mjs';

const site = 'https://flight-crawler-frontend.onrender.com';
const token = 'sxf_' + 'a'.repeat(64);
const ok = body => Response.json(body);
const at = new Date('2026-12-01T08:00:00Z');

test('MCP only sends the fixture token to the fixed MCP endpoint and asserts real tool results', async () => {
  const names = [];
  const mock = async (url, options) => {
    assert.equal(options.redirect, 'manual');
    if (url.startsWith(site)) {
      assert.equal(options.headers, undefined);
      return ok({ destinations: [{ destination: '海口', hasReturn: true, flightCount: 1, returnFlightCount: 1 }] });
    }
    assert.equal(url, 'https://flight-crawler.onrender.com/api/mcp');
    assert.equal(options.headers.authorization, `Bearer ${token}`);
    const { id, method, params } = JSON.parse(options.body);
    names.push(params?.name ?? method);
    return ok({ jsonrpc: '2.0', id, result: method === 'tools/list'
      ? { tools: [{ name: 'search_flights' }, { name: 'find_round_trips' }] }
      : { structuredContent: { coverage: 'full', inventory: 'snapshot_not_live', flights: [{ flightNo: 'HU123' }], trips: [{ outbound: [{}], inbound: [{}] }] } } });
  };
  await verifyMcp(token, mock, at);
  assert.deepEqual(names, ['tools/list', 'search_flights', 'find_round_trips']);
  await assert.rejects(verifyMcp('invalid', mock, at), /fixture token/i);
  let toolAttempts = 0;
  await assert.rejects(verifyMcp(token, async url => {
    if (url.startsWith(site)) return ok({ destinations: [{ destination: '海口', hasReturn: true, flightCount: 1, returnFlightCount: 1 }] });
    toolAttempts++;
    throw new Error('transport failure');
  }, at), /request failed/);
  assert.equal(toolAttempts, 1, 'MCP RPC requests must not be automatically replayed');
});

test('OAuth preflight retries a transient transport failure once, but never retries a denied request', async () => {
  const authorize = new URL('https://github.com/login/oauth/authorize?client_id=client&state=opaque&response_type=code&code_challenge_method=S256&code_challenge=fixture-challenge');
  authorize.searchParams.set('redirect_uri', `${site}/api/auth/callback/github`);
  let calls = 0;
  await verifyOAuthStart(async () => {
    if (++calls === 1) throw new DOMException('timeout', 'TimeoutError');
    return ok({ url: authorize.href });
  });
  assert.equal(calls, 2);
  calls = 0;
  await verifyOAuthStart(async () => ++calls === 1 ? new Response(null, { status: 503 }) : ok({ url: authorize.href }));
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(verifyOAuthStart(async () => { calls++; return new Response(null, { status: 403 }); }), /HTTP 403/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(verifyOAuthStart(async () => { calls++; throw new Error('offline'); }), /request failed/);
  assert.equal(calls, 2);
});

test('OAuth start checks GitHub authorize host and exact production callback without following it', async () => {
  const authorize = new URL('https://github.com/login/oauth/authorize?client_id=client&state=opaque&response_type=code&code_challenge_method=S256&code_challenge=fixture-challenge');
  authorize.searchParams.set('redirect_uri', `${site}/api/auth/callback/github`);
  await verifyOAuthStart(async (url, opts) => {
    assert.equal(url, `${site}/api/auth/sign-in/social`);
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.headers.origin, site);
    return ok({ url: authorize.href });
  });
  authorize.searchParams.delete('code_challenge');
  await assert.rejects(verifyOAuthStart(async () => ok({ url: authorize.href })), /PKCE/);
  authorize.searchParams.set('code_challenge', 'fixture-challenge');
  authorize.searchParams.set('redirect_uri', 'https://example.org/wrong');
  await assert.rejects(verifyOAuthStart(async () => ok({ url: authorize.href })), /callback target/);
});
