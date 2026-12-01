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
});

test('OAuth start checks GitHub authorize host and exact production callback without following it', async () => {
  const authorize = new URL('https://github.com/login/oauth/authorize?client_id=client&state=opaque');
  authorize.searchParams.set('redirect_uri', `${site}/api/auth/callback/github`);
  await verifyOAuthStart(async (url, opts) => {
    assert.equal(url, `${site}/api/auth/sign-in/social`);
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.headers.origin, site);
    return ok({ url: authorize.href });
  });
  authorize.searchParams.set('redirect_uri', 'https://example.org/wrong');
  await assert.rejects(verifyOAuthStart(async () => ok({ url: authorize.href })), /callback target/);
});
