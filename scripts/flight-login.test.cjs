const test = require('node:test');
const assert = require('node:assert/strict');
const { login } = require('./flight-login.cjs');

const origin = 'https://flight.example.test';
const token = 's'.repeat(40);
const device = { device_code: 'd'.repeat(40), user_code: 'ABCD-EFGH', verification_uri: `${origin}/#/cli-authorize`, expires_in: 600, interval: 5 };
function harness(replies) {
  const requests = [], opened = [], output = [];
  const io = { fetch: async (url, options) => {
    requests.push({ url, ...options });
    return replies.shift();
  }, openBrowser: async url => opened.push(url), sleep: async () => {}, stderr: { write: text => output.push(text) } };
  return { io, requests, opened, output };
}

test('browser approval holds its token only in memory and revokes the independent session', async () => {
  const h = harness([Response.json(device), Response.json({ error: 'authorization_pending' }, { status: 400 }),
    Response.json({ access_token: token, expires_in: 3600, token_type: 'Bearer' }), new Response(null, { status: 204 })]);
  const credential = await login(origin, h.io);
  assert.equal(credential.token, token);
  assert.deepEqual(h.opened, [`${origin}/#/cli-authorize?user_code=ABCD-EFGH`]);
  assert(h.requests.every(request => request.redirect === 'error'));
  assert(!JSON.stringify(h.output).includes(token));
  assert(!JSON.stringify(h.output).includes(device.device_code));
  await credential.revoke();
  assert.equal(h.requests.at(-1).url, `${origin}/api/account/cli-session`);
  assert.equal(h.requests.at(-1).headers.authorization, `Bearer ${token}`);
});

test('rejects a cross-origin verification URL before opening a browser or polling', async () => {
  const h = harness([Response.json({ ...device, verification_uri: 'https://untrusted.example.test/' })]);
  await assert.rejects(login(origin, h.io));
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.opened, []);
});

test('denied or invalid device grants do not retry or reveal error payloads', async () => {
  for (const error of ['access_denied', 'invalid_grant', 'expired_token']) {
    const h = harness([Response.json(device), Response.json({ error, error_description: token }, { status: 400 })]);
    await assert.rejects(login(origin, h.io), exception => !String(exception).includes(token));
    assert.equal(h.requests.length, 2);
    assert(!h.output.join('').includes(token));
  }
});

test('respects polling intervals and slows down without retrying other errors', async () => {
  const h = harness([Response.json(device), Response.json({ error: 'slow_down' }, { status: 400 }),
    Response.json({ access_token: token, expires_in: 3600, token_type: 'Bearer' })]);
  const delays = [];
  h.io.sleep = async ms => delays.push(ms);
  await login(origin, h.io);
  assert(delays.includes(10000));
});

test('repeated slow-down responses keep increasing the RFC polling interval', async () => {
  const h = harness([Response.json(device), ...Array.from({ length: 7 }, () => Response.json({ error: 'slow_down' }, { status: 400 })),
    Response.json({ access_token: token, expires_in: 3600, token_type: 'Bearer' })]);
  const delays = [];
  h.io.sleep = async ms => delays.push(ms);
  await login(origin, h.io);
  assert.deepEqual(delays, [10000, 15000, 20000, 25000, 30000, 35000, 40000]);
});

test('cancellation and oversized auth responses fail closed', async () => {
  const h = harness([Response.json(device)]);
  await assert.rejects(login(origin, { ...h.io, signal: AbortSignal.abort() }));
  assert.equal(h.requests.length, 0);
  const huge = harness([new Response('x'.repeat(65537))]);
  await assert.rejects(login(origin, huge.io));
  assert.deepEqual(huge.opened, []);
});
