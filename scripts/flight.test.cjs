const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const origin = 'http://127.0.0.1:3010';
const token = 'fixture-cli-secret-never-print';
const session = '00000000-0000-4000-8000-000000000001';
const plan = 'a'.repeat(64);
async function invoke(args, options = {}) {
  let out = '', err = '';
  const calls = [];
  const result = await require('./flight.cjs').run(args, {
    env: { FLIGHT_CLI_TOKEN: token },
    stdin: Readable.from([]),
    stdout: { write: value => { out += value; } },
    stderr: { write: value => { err += value; } },
    fetch: async (...input) => { calls.push(input); return Response.json({ fixture: true }); },
    ...options,
  });
  return { code: result, out, err, calls, data: out ? JSON.parse(out) : null, error: err ? JSON.parse(err) : null };
}
const args = (...command) => ['--origin', origin, ...command];
const input = value => Readable.from([JSON.stringify(value)]);

test('help is structured, import has no side effects, and origins are explicit and canonical', async () => {
  assert.equal(typeof require('./flight.cjs').run, 'function');
  const help = await invoke(['help']);
  assert.equal(help.code, 0);
  assert(help.data.commands.includes('sessions list'));
  assert.equal(help.calls.length, 0);
  for (const value of [undefined, 'http://example.test', 'https://example.test/', 'https://u:p@example.test', 'https://example.test/path', 'https://example.test?x=1']) {
    const result = await invoke(value ? ['--origin', value, 'account'] : ['account']);
    assert.equal(result.code, 2);
    assert.equal(result.calls.length, 0);
  }
});

test('read commands preserve query data and put credentials only in Authorization', async () => {
  const result = await invoke(args('flights'), { stdin: input({ origin: '上海浦东', page: 2 }) });
  assert.equal(result.code, 0);
  assert.equal(result.data.status, 200);
  const [url, options] = result.calls[0];
  assert.equal(new URL(url).origin, origin);
  assert.equal(new URL(url).pathname, '/api/flights');
  assert.equal(new URL(url).searchParams.get('origin'), '上海浦东');
  assert.equal(options.headers.authorization, `Bearer ${token}`);
  assert.equal(options.redirect, 'manual');
  assert.equal(options.method, 'GET');
  assert.equal(options.body, undefined);
  assert.equal(options.headers.cookie, undefined);
  assert.equal(options.headers.origin, undefined);
  assert(!result.out.includes(token));
});

test('safe defaults reject writes, model calls, deletion and unconfirmed remote writes before network', async () => {
  const cases = [
    [args('sessions', 'new'), undefined],
    [args('request', 'DELETE', '/flights/1', '--allow-write'), undefined],
    [args('chat', 'send', '--allow-write'), { text: '查航班' }],
    [['--origin', 'https://example.test', 'sessions', 'update', session, '--allow-write'], { title: '新标题' }],
    [args('request', 'POST', '/routes/ai-trip/plan', '--allow-write'), { origin: '上海' }],
    [args('request', 'POST', '/routes/ai-trip/lab-chat', '--allow-model'), {}],
    [args('request', 'POST', '/routes/ai-trip/chat/', '--allow-write'), {}],
    [args('request', 'POST', '/ROUTES/AI-TRIP/CHAT', '--allow-write'), {}],
    [args('request', 'POST', '/routes/ai-trip/interpret', '--allow-write'), { text: '上海出发' }],
  ];
  for (const [command, body] of cases) {
    const result = await invoke(command, { stdin: body === undefined ? input({}) : input(body) });
    assert.equal(result.code, 2, command.join(' '));
    assert.equal(result.calls.length, 0);
  }
});

test('named session, chat and plan commands use the formal API and revision/message identifiers', async () => {
  const cases = [
    [['sessions', 'list'], undefined, 'GET', '/api/routes/ai-trip/conversations'],
    [['sessions', 'show', session], undefined, 'GET', '/api/routes/ai-trip/conversation'],
    [['sessions', 'resume', session, '--allow-write'], undefined, 'POST', `/api/routes/ai-trip/conversations/${session}/resume`],
    [['sessions', 'update', session, '--allow-write'], { group: '周末' }, 'PATCH', `/api/routes/ai-trip/conversations/${session}`],
    [['sessions', 'new', '--allow-write'], undefined, 'DELETE', '/api/routes/ai-trip/conversation'],
    [['plans', 'list', session], undefined, 'GET', `/api/routes/ai-trip/conversations/${session}/plans`],
    [['plans', 'save', session, '--allow-write'], { messageId: 'source', city: '长沙' }, 'POST', `/api/routes/ai-trip/conversations/${session}/plans`],
    [['plans', 'update', session, plan, '--allow-write'], { revision: 1, notes: '待确认酒店' }, 'PATCH', `/api/routes/ai-trip/conversations/${session}/plans/${plan}`],
    [['chat', 'send', '--allow-write', '--allow-model'], { id: 'retry-id', text: '查上海出发航班', sessionId: session }, 'POST', '/api/routes/ai-trip/conversation'],
  ];
  for (const [command, body, method, path] of cases) {
    const result = await invoke(args(...command), { stdin: body === undefined ? input({}) : input(body) });
    assert.equal(result.code, 0, command.join(' '));
    assert.equal(result.calls[0][1].method, method);
    assert.equal(new URL(result.calls[0][0]).pathname, path);
    if (body) assert.deepEqual(JSON.parse(result.calls[0][1].body), body);
    if (command[1] === 'show') assert.equal(new URL(result.calls[0][0]).searchParams.get('sessionId'), session);
  }
});

test('first chat generates an id but defaults to an explicit null session, never silently appending', async () => {
  const result = await invoke(args('chat', 'send', '--allow-write', '--allow-model'), { stdin: input({ text: '查航班' }) });
  assert.equal(result.code, 0);
  const body = JSON.parse(result.calls[0][1].body);
  assert.match(body.id, /^[\w-]{1,64}$/);
  assert.equal(body.sessionId, null);
});

test('remote writes require a matching exact origin and allow explicit generic deletion', async () => {
  const result = await invoke(['--origin', 'https://example.test', 'request', 'DELETE', '/flights/1', '--allow-write', '--allow-delete', '--confirm-origin', 'https://example.test']);
  assert.equal(result.code, 0);
  const denied = await invoke(['--origin', 'https://example.test', 'sessions', 'new', '--allow-write', '--confirm-origin', 'https://other.test']);
  assert.equal(denied.code, 2);
  assert.equal(denied.calls.length, 0);
});

test('known deterministic POST searches need no write permission and do not enable model endpoints', async () => {
  const result = await invoke(args('request', 'POST', '/routes/explore'), { stdin: input({ origin: '上海' }) });
  assert.equal(result.code, 0);
  assert.equal(result.calls[0][1].method, 'POST');
});

test('generic paths cannot escape the origin or touch authentication and token-issuing endpoints', async () => {
  for (const path of ['https://other.test/api/account', '//other.test/api/account', '/api/../account', '/%2e%2e/account', '/%252e%252e/account', '/api\\account', '/account#secret', '/auth/get-session', '/api/auth/get-session', '/account/mcp/token', '/admin/mcp-users/id/token', '/account?token=secret']) {
    const result = await invoke(args('request', 'GET', path));
    assert.equal(result.code, 2, path);
    assert.equal(result.calls.length, 0);
  }
});

test('malformed flags, identifiers, bodies and oversized input are rejected before network', async () => {
  const cases = [
    [args('account', '--token', token), ''],
    [args('account', '--data', '{}'), ''],
    [args('sessions', 'show', 'invalid'), '{}'],
    [args('sessions', 'update', session, '--allow-write'), '{"title":""}'],
    [args('plans', 'update', session, plan, '--allow-write'), '{"revision":0,"notes":"x"}'],
    [args('chat', 'send', '--allow-write', '--allow-model'), '{"text":"x","extra":true}'],
    [args('flights'), '{'],
    [args('flights'), '[]'],
    [args('flights'), '{"nested":{"field":true}}'],
    [args('flights'), ' '.repeat(65537)],
    [args('flights'), '{"token":"secret"}'],
  ];
  for (const [command, body] of cases) {
    const result = await invoke(command, { stdin: Readable.from([body]) });
    assert.equal(result.code, 2);
    assert.equal(result.calls.length, 0);
    assert(!result.err.includes(token));
  }
});

test('redirects are never followed and transport errors never expose credentials or raw details', async () => {
  let count = 0;
  const redirect = await invoke(args('account'), { fetch: async (_url, options) => {
    count++;
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: `https://other.test/${token}` } });
  } });
  assert.equal(redirect.code, 6);
  assert.equal(count, 1);
  assert(!redirect.err.includes(token));
  const failure = await invoke(args('account'), { fetch: async () => { throw new Error(`provider raw error ${token}`); } });
  assert.equal(failure.code, 6);
  assert(!failure.err.includes('provider raw'));
  assert(!failure.err.includes(token));
});

test('HTTP authorization failures have stable codes and explicit negative assertions can pass', async () => {
  for (const status of [401, 403]) {
    const result = await invoke(args('account'), { fetch: async () => Response.json({ message: `raw ${token}` }, { status }) });
    assert.equal(result.code, 3);
    assert.equal(result.error.error.status, status);
    assert(!result.err.includes(token));
  }
  const negative = await invoke(args('request', 'GET', '/admin/mcp-users', '--expect-status', '403'), { fetch: async () => Response.json({ statusCode: 403 }, { status: 403 }) });
  assert.equal(negative.code, 0);
  assert.equal(negative.data.status, 403);
});

test('JSON subset and HTTP assertions are deterministic and never evaluate code', async () => {
  const response = () => Response.json({ rows: [{ city: '长沙', price: 100 }], count: 1 });
  assert.equal((await invoke(args('flights', '--expect-json', '{"rows":[{"city":"长沙"}]}'), { fetch: response })).code, 0);
  assert.equal((await invoke(args('flights', '--expect-json', '{"count":2}'), { fetch: response })).code, 5);
  assert.equal((await invoke(args('flights', '--expect-status', '201'), { fetch: response })).code, 5);
  assert.equal((await invoke(args('flights', '--expect-json', 'process.exit(0)'), { fetch: response })).code, 2);
});

test('response output scrubs secret fields and the active bearer even when echoed in text', async () => {
  const result = await invoke(args('account'), { fetch: async () => Response.json({ name: 'Member', hasToken: true, access_token: 'hidden', cookie: 'hidden', nested: { secret: 'hidden' }, message: `echo ${token}` }) });
  assert.equal(result.code, 0);
  assert.equal(result.data.data.hasToken, true);
  assert.equal(result.data.data.access_token, '[redacted]');
  assert.equal(result.data.data.nested.secret, '[redacted]');
  assert(!result.out.includes(token));
  assert(!result.out.includes('hidden'));
});

test('sensitive response containers are redacted as a whole, not just direct string fields', async () => {
  const result = await invoke(args('account'), { fetch: async () => Response.json({ hasToken: false, credentials: ['hidden-array'], secret: { value: 'hidden-object' } }) });
  assert.equal(result.code, 0);
  assert.equal(result.data.data.hasToken, false);
  assert(!result.out.includes('hidden-array'));
  assert(!result.out.includes('hidden-object'));
});

test('oversized or non-JSON responses fail closed', async () => {
  for (const response of [() => new Response('<html>not the API</html>', { headers: { 'content-type': 'text/html' } }), () => new Response('x', { headers: { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024 + 1) } }), () => new Response('"' + 'x'.repeat(2 * 1024 * 1024) + '"', { headers: { 'content-type': 'application/json' } })]) {
    const result = await invoke(args('flights'), { fetch: response });
    assert.equal(result.code, 6);
    assert.equal(result.out, '');
  }
});

test('network and input waiting are bounded and caller cancellation is distinct', async () => {
  const timeout = await invoke(args('account', '--timeout-ms', '100'), { fetch: () => new Promise(() => {}) });
  assert.equal(timeout.code, 6);
  assert.equal(timeout.error.error.code, 'timeout');
  const cancelled = await invoke(args('account'), { signal: AbortSignal.abort() });
  assert.equal(cancelled.code, 130);
  assert.equal(cancelled.calls.length, 0);
  const stalled = await invoke(args('account', '--timeout-ms', '100'), { stdin: new Readable({ read() {} }) });
  assert.equal(stalled.code, 6);
});

test('browser login credentials remain in memory and are revoked after success or command failure', async () => {
  for (const status of [200, 403]) {
    let revoked = 0, authenticated = 0;
    const result = await invoke(args('login', 'account'), { env: {}, login: async (selected, io) => {
      assert.equal(selected, origin);
      assert(io.signal instanceof AbortSignal);
      authenticated++;
      return { token, revoke: async () => { revoked++; } };
    }, fetch: async (_url, options) => {
      assert.equal(options.headers.authorization, `Bearer ${token}`);
      return Response.json({ isAdmin: false }, { status });
    } });
    assert.equal(result.code, status === 200 ? 0 : 3);
    assert.equal(authenticated, 1);
    assert.equal(revoked, 1);
    assert(!result.out.includes(token));
    assert(!result.err.includes(token));
  }
});

test('revocation failures fail closed and remain visible alongside an authorization failure', async () => {
  for (const status of [200, 403]) {
    const result = await invoke(args('login', 'account'), { env: {}, login: async () => ({ token, revoke: async () => { throw new Error(token); } }),
      fetch: async () => Response.json({ isAdmin: false }, { status }) });
    assert.equal(result.code, status === 200 ? 6 : 3);
    assert.equal(result.out, '');
    assert.equal(result.error.error.revocationFailed, true);
    assert(!result.err.includes(token));
  }
});

test('the default browser adapter is wired without any credential file or custom login hook', async () => {
  const calls = [], opened = [];
  const temporary = 'z'.repeat(40);
  const result = await invoke(args('login', 'account'), { env: {}, openBrowser: async url => opened.push(url), fetch: async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/device/code')) return Response.json({ device_code: 'd'.repeat(40), user_code: 'ABCD-EFGH', verification_uri: `${origin}/#/cli-authorize`, expires_in: 600, interval: 5 });
    if (url.endsWith('/device/token')) return Response.json({ access_token: temporary, expires_in: 3600, token_type: 'Bearer' });
    if (url.endsWith('/cli-session')) return new Response(null, { status: 204 });
    return Response.json({ isAdmin: false });
  } });
  assert.equal(result.code, 0);
  assert.equal(opened.length, 1);
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1).options.method, 'DELETE');
  assert(!result.out.includes(temporary));
  assert(!result.err.includes(temporary));
});

test('cancelling an authenticated command still revokes with a fresh cleanup signal', async () => {
  const controller = new AbortController();
  let revoked = 0;
  const result = await invoke(args('login', 'account'), { env: {}, signal: controller.signal,
    login: async () => ({ token, revoke: async signal => { assert.equal(signal.aborted, false); revoked++; } }),
    fetch: () => { controller.abort(); return new Promise(() => {}); },
  });
  assert.equal(result.code, 130);
  assert.equal(revoked, 1);
});

test('terminal interruption reaches structured cancellation instead of skipping cleanup', { timeout: 5000 }, async () => {
  const { createServer } = require('node:http');
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const entered = Promise.withResolvers();
  const server = createServer(() => entered.resolve()).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const child = spawn(process.execPath, [require.resolve('./flight.cjs'), '--origin', `http://127.0.0.1:${server.address().port}`, 'account'], {
    env: { PATH: process.env.PATH, FLIGHT_CLI_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', value => { stderr += value; });
  const closed = once(child, 'close');
  try {
    await entered.promise;
    child.kill('SIGINT');
    const [code, signal] = await closed;
    assert.equal(signal, null);
    assert.equal(code, 130);
    assert.equal(JSON.parse(stderr).error.code, 'cancelled');
    assert(!stderr.includes(token));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('invalid commands and denied writes never open browser authorization', async () => {
  let logins = 0;
  const result = await invoke(args('login', 'sessions', 'new'), { login: async () => { logins++; throw new Error(token); } });
  assert.equal(result.code, 2);
  assert.equal(logins, 0);
});
