// Real Nest + Better Auth + PostgreSQL + Chrome; only GitHub/model network responses are synthetic.
// No provider overrides, test logins, or bypass routes are added to the app.
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { assertDisposableDatabase } = require('./regression-coverage.cjs');
const { run: runCli } = require('../../scripts/flight.cjs');
const backend = createRequire(resolve(__dirname, '../../backend/package.json'));
const { Pool } = backend('pg');
const puppeteer = backend('puppeteer');

async function check() {
  const connection = new URL(assertDisposableDatabase(process.env.TEST_TRIP_AI_DATABASE_URL));
  const pool = new Pool({ connectionString: connection.href, connectionTimeoutMillis: 5000 });
  const schema = `oauth_browser_${randomBytes(6).toString('hex')}`;
  const cwd = process.cwd();
  const fixtureDir = mkdtempSync(resolve(tmpdir(), 'flight-oauth-runtime-'));
  // ConfigModule resolves .env from cwd outside NODE_ENV=test. Never let it read a developer's file.
  process.chdir(fixtureDir);
  const realFetch = globalThis.fetch;
  const codes = new Map(), tokens = new Map();
  const providerCalls = [];
  const networkErrors = [];
  const clientId = 'isolated-oauth-fixture', clientSecret = randomBytes(32).toString('hex');
  let app, previewServer, browser, origin, api;
  let scenario = 'success', lastCallback;
  let modelCalls = 0;
  const day = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const criteria = { origin: '上海浦东', destination: '长沙', startDate: day(3), endDate: day(5), card: '666', maxTransfers: 0,
    maxLeaveDays: null, minStayHours: null, maxStayHours: null, departureWeekday: null, arrivalWeekday: null,
    departAfter: null, arriveBefore: null, unresolved: [] };
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    connection.searchParams.set('options', `-c search_path=${schema}`);
    // Remove inherited service credentials: the fixture must never contact production or a model.
    for (const name of Object.keys(process.env)) {
      if (/^(SITE_AUTH_|SITE_ADMIN_|TRIP_|LANGFUSE_|OTEL_|DEEPSEEK_|FLIGHT_|DB_|CRAWLER_)/.test(name)) delete process.env[name];
    }
    // Better Auth deliberately skips origin validation in NODE_ENV=test; exercise its real guards instead.
    Object.assign(process.env, { NODE_ENV: 'development', DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false', TRIP_AI_ENABLED: 'true', RENDER: '',
      DEEPSEEK_API_KEY: 'isolated-model-fixture', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1', DEEPSEEK_MODEL: 'deepseek-flash', TRIP_CHAT_DATABASE_URL: connection.href,
      FLIGHT_MCP_QUOTA_DATABASE_URL: connection.href, SITE_AUTH_ENABLED: 'true', SITE_AUTH_SECRET: randomBytes(32).toString('hex'),
      SITE_AUTH_GITHUB_CLIENT_ID: clientId, SITE_AUTH_GITHUB_CLIENT_SECRET: clientSecret });
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if ([origin, api].includes(url.origin)) return realFetch(input, init);
      const endpoint = `${url.origin}${url.pathname}`;
      if (endpoint === 'http://127.0.0.1:1/chat/completions') {
        const input = await request.json();
        assert.equal(input.tools[0].function.name, 'search_round_trips');
        modelCalls++;
        if (input.messages.at(-1)?.role === 'tool') {
          return Response.json({ id: 'cli-model-final', model: 'deepseek-flash', usage: { prompt_tokens: 41, completion_tokens: 13, total_tokens: 54 },
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '已根据工具结果完成查询。' } }] });
        }
        return Response.json({ id: 'cli-model-fixture', model: 'deepseek-flash', usage: { prompt_tokens: 41, completion_tokens: 13, total_tokens: 54 },
          choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
            tool_calls: [{ id: 'cli-flight-search', type: 'function', function: { name: 'search_round_trips', arguments: JSON.stringify(criteria) } }] } }] });
      }
      providerCalls.push(endpoint);
      if (endpoint === 'https://github.com/login/oauth/access_token') {
        assert.equal(request.method, 'POST');
        const form = new URLSearchParams(await request.text());
        const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
        assert(form.get('client_id') === clientId && form.get('client_secret') === clientSecret || request.headers.get('authorization') === basic);
        assert.equal(form.get('redirect_uri'), `${origin}/api/auth/callback/github`);
        assert.equal(form.get('grant_type'), 'authorization_code');
        const code = form.get('code');
        const entry = codes.get(code);
        assert(entry, 'Token exchange must use a code issued by the synthetic provider');
        codes.delete(code);
        assert.match(form.get('code_verifier') ?? '', /^[A-Za-z0-9._~-]{43,128}$/);
        assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), entry.challenge, 'PKCE must bind the exchanged code to this authorization');
        if (entry.mode === 'exchange-failure') return Response.json({ error: 'bad_verification_code' }, { status: 400 });
        if (entry.mode === 'token-redirect') return new Response(null, { status: 302, headers: { location: 'https://unexpected.example.test/token' } });
        const token = randomBytes(32).toString('hex');
        tokens.set(token, entry.mode);
        return Response.json({ access_token: token, token_type: 'bearer', scope: 'read:user,user:email' });
      }
      if (['https://api.github.com/user', 'https://api.github.com/user/emails'].includes(endpoint)) {
        assert.equal(request.method, 'GET');
        const mode = tokens.get(request.headers.get('authorization')?.replace(/^Bearer /i, ''));
        assert(mode, 'GitHub profile requests require the exchanged fixture token');
        if (url.pathname === '/user') return Response.json({ id: mode === 'unverified' ? 902 : 901, login: 'oauth-fixture', name: 'OAuth Fixture', email: null, avatar_url: null });
        return Response.json([{ email: mode === 'unverified' ? 'unverified@example.test' : 'oauth-fixture@example.test', primary: true, verified: mode !== 'unverified' }]);
      }
      networkErrors.push(endpoint);
      throw new Error('Unexpected external request blocked by OAuth fixture');
    };
    const { NestFactory } = backend('@nestjs/core');
    const { AppModule } = backend('./dist/app.module');
    const { SiteAuthService } = backend('./dist/modules/route/site-auth.service');
    app = await NestFactory.create(AppModule, { logger: false });
    const auth = app.get(SiteAuthService);
    app.use(auth.middleware);
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    const { DataSource } = backend('typeorm');
    const { Flight } = backend('./dist/modules/flight/entities/flight.entity');
    await app.get(DataSource).getRepository(Flight).insert([
      { flightNo: 'HU1001', origin: '上海浦东', destination: '长沙', date: day(3) },
      { flightNo: 'HU1002', origin: '长沙', destination: '上海浦东', date: day(5) },
    ].map(({ date, ...flight }) => ({ ...flight, departureTime: new Date(`${date}T15:00:00Z`), arrivalTime: new Date(`${date}T17:00:00Z`),
      crawledAt: new Date(), cardType: '666权益卡航班', has666Card: true })));
    api = await app.getUrl();
    const { preview } = await import('vite');
    previewServer = await preview({ root: resolve(__dirname, '..'), preview: { host: '127.0.0.1', port: 0, proxy: { '/api': api } } });
    origin = `http://127.0.0.1:${previewServer.httpServer.address().port}`;
    process.env.SITE_AUTH_ORIGIN = origin;
    auth.initialize();
    browser = await puppeteer.launch({ headless: 'new', executablePath: process.env.PUPPETEER_EXECUTABLE_PATH });
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.setRequestInterception(true);
    page.on('request', request => {
      void (async () => {
        const url = new URL(request.url());
        if (url.origin === origin && url.pathname === '/api/auth/callback/github' && scenario === 'missing-browser-cookie') {
          return request.continue({ headers: { ...request.headers(), cookie: '' } });
        }
        if (url.origin === origin || url.protocol === 'data:') return request.continue();
        if (url.origin === 'https://github.com' && url.pathname === '/login/oauth/authorize') {
          assert.equal(url.searchParams.get('client_id'), clientId);
          assert.equal(url.searchParams.get('redirect_uri'), `${origin}/api/auth/callback/github`);
          assert(url.searchParams.get('state'), 'OAuth must send state');
          assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
          assert(url.searchParams.get('code_challenge'));
          const callback = new URL(url.searchParams.get('redirect_uri'));
          callback.searchParams.set('state', url.searchParams.get('state'));
          if (scenario === 'denied') callback.searchParams.set('error', 'access_denied');
          else if (scenario !== 'missing-code') {
            const code = randomBytes(16).toString('hex');
            codes.set(code, { mode: scenario, challenge: url.searchParams.get('code_challenge') });
            callback.searchParams.set('code', code);
          }
          if (scenario === 'tampered-state') callback.searchParams.set('state', 'invalid-fixture-state');
          if (scenario === 'missing-state') callback.searchParams.delete('state');
          lastCallback = callback.href;
          return request.respond({ status: 302, headers: { location: callback.href } });
        }
        networkErrors.push(`${url.origin}${url.pathname}`);
        return request.abort('blockedbyclient');
      })().catch(error => { networkErrors.push(error.message); void request.abort().catch(() => {}); });
    });
    const post = (path, body) => page.evaluate(async (path, body) => {
      const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return response.status;
    }, path, body);
    const account = () => page.evaluate(async () => {
      const response = await fetch('/api/account');
      return { status: response.status, body: await response.json() };
    });
    const login = async mode => {
      scenario = mode;
      await page.goto(`${origin}/#/account`, { waitUntil: 'networkidle0' });
      const finished = page.waitForNavigation({ waitUntil: 'networkidle0' });
      await page.waitForFunction(() => {
        const button = [...document.querySelectorAll('button')].find(element => element.textContent.replace(/\s/g, '').includes('使用GitHub登录'));
        if (!button || button.disabled) return false;
        button.click();
        return true;
      });
      await finished;
      assert.equal(new URL(page.url()).origin, origin, 'OAuth must return to the local app');
    };
    await page.goto(`${origin}/#/account`, { waitUntil: 'networkidle0' });
    assert.equal((await account()).status, 401);
    for (const source of [undefined, 'https://untrusted.example.test']) {
      const response = await realFetch(`${api}/api/auth/sign-in/social`, { method: 'POST',
        headers: { 'content-type': 'application/json', ...(source && { origin: source }) },
        body: JSON.stringify({ provider: 'github', callbackURL: `${origin}/#/account` }) });
      assert.equal(response.status, 404, 'Missing or untrusted request origins must not start OAuth');
      await response.body?.cancel();
    }
    const unsafeStart = await post('/api/auth/sign-in/social', { provider: 'github', callbackURL: 'https://untrusted.example.test/' });
    assert.equal(unsafeStart, 403, 'Untrusted callback URLs must be rejected');
    for (const mode of ['denied', 'tampered-state', 'missing-state', 'missing-code', 'missing-browser-cookie', 'exchange-failure', 'token-redirect', 'unverified']) {
      const before = providerCalls.length;
      await login(mode);
      assert.equal((await account()).status, 401, `${mode}: must not create an authenticated account`);
      assert(new URL(page.url()).searchParams.has('error'), `${mode}: expected explicit OAuth error redirect`);
      if (['denied', 'tampered-state', 'missing-state', 'missing-code', 'missing-browser-cookie'].includes(mode)) assert.equal(providerCalls.length, before, `${mode}: must not exchange a token`);
      console.log(`PASS oauth-${mode}: rejected without a website session`);
    }
    await login('success');
    const first = await account();
    assert.equal(first.status, 200);
    assert.equal(first.body.email, 'oauth-fixture@example.test');
    assert.equal(first.body.isAdmin, false);
    await page.waitForFunction(() => document.body.innerText.includes('oauth-fixture@example.test'));
    const sessionCookie = (await page.cookies()).find(cookie => cookie.name === 'flight-site.session_token');
    assert(sessionCookie?.httpOnly, 'Session must use an HttpOnly cookie');
    assert(!await page.evaluate(() => document.cookie.includes('flight-site.session_token')), 'JavaScript must not read the session cookie');
    const devicePost = body => realFetch(`${origin}/api/auth/device/code`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    for (const body of [{ client_id: 'unknown' }, { client_id: 'flight-cli', user_id: 'another-account' }, { client_id: 'flight-cli', scope: 'admin' }]) {
      const response = await devicePost(body);
      assert(response.status >= 400 && response.status < 500, 'invalid or pre-bound device requests must be rejected');
      await response.body?.cancel();
    }
    assert.equal(await post('/api/auth/device/code', { client_id: 'flight-cli' }), 403, 'browser cookies cannot request a CLI token');
    assert.equal((await realFetch(`${origin}/api/auth/device?user_code=ABCD-EFGH`)).status, 403);
    const deviceResponse = await devicePost({ client_id: 'flight-cli' });
    assert.equal(deviceResponse.status, 200, 'the official device authorization endpoint must be reachable without a browser cookie');
    const device = await deviceResponse.json();
    assert.equal(new URL(device.verification_uri).origin, origin);
    assert.equal((await realFetch(`${origin}/api/account`, { headers: { authorization: `Bearer ${decodeURIComponent(sessionCookie.value).split('.')[0]}` } })).status, 401, 'browser sessions cannot be reused as CLI credentials');
    const deviceReview = await page.evaluate(async code => {
      const response = await fetch(`/api/auth/device?user_code=${encodeURIComponent(code)}`);
      return { status: response.status, data: await response.json() };
    }, device.user_code);
    assert.equal(deviceReview.status, 200);
    assert.equal(deviceReview.data.client_id, 'flight-cli');
    assert.equal(await post('/api/auth/device/approve', { userCode: device.user_code }), 200);
    const redeemed = await realFetch(`${origin}/api/auth/device/token`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'flight-cli', device_code: device.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) });
    assert.equal(redeemed.status, 200);
    const cli = await redeemed.json();
    assert.equal(redeemed.headers.get('set-auth-token'), null);
    assert.equal(redeemed.headers.get('set-cookie'), null, 'CLI tokens must not become website cookies');
    const replay = await realFetch(`${origin}/api/auth/device/token`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'flight-cli', device_code: device.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) });
    assert.equal(replay.status, 400, 'device codes can only be redeemed once');
    await replay.body?.cancel();
    assert(cli.expires_in > 0 && cli.expires_in <= 3600, 'CLI sessions must be short-lived, not the seven-day website lifetime');
    const cliHeaders = { authorization: `Bearer ${cli.access_token}` };
    assert.equal((await realFetch(`${origin}/api/account`, { headers: cliHeaders })).status, 200);
    assert.equal((await realFetch(`${origin}/api/admin/mcp-users`, { headers: cliHeaders })).status, 403);
    assert.equal((await realFetch(`${origin}/api/account`, { headers: { ...cliHeaders, origin } })).status, 403);
    const business = async (command, input = {}, expectedStatus) => {
      let out = '', err = '';
      const result = await runCli(['--origin', origin, ...command, ...(expectedStatus ? ['--expect-status', String(expectedStatus)] : [])], {
        env: { FLIGHT_CLI_TOKEN: cli.access_token }, fetch: realFetch, stdin: JSON.stringify(input),
        stdout: { write: text => { out += text; } }, stderr: { write: text => { err += text; } },
      });
      assert.equal(result, 0, `CLI ${command.join(' ')}: ${err}`);
      return JSON.parse(out).data;
    };
    const foundFlights = await business(['flights'], { origin: '上海浦东', destination: '长沙', startDate: day(3), endDate: day(5), flightType: '666权益卡航班' });
    assert.equal(foundFlights[0].flightNo, 'HU1001');
    const turn = await business(['chat', 'send', '--allow-write', '--allow-model'], { id: 'cli-fixture-message', text: '上海浦东到长沙，666卡，有哪些直飞往返？' });
    assert.equal(modelCalls, 2);
    assert.equal(turn.reply.results.destinations[0].city, '长沙');
    const sessionId = turn.sessionId;
    assert.equal((await business(['sessions', 'list'])).sessions[0].id, sessionId);
    await business(['sessions', 'update', sessionId, '--allow-write'], { title: 'CLI 合成行程', group: '隔离回归' });
    assert.equal((await business(['sessions', 'show', sessionId])).turns[0].message.id, 'cli-fixture-message');
    const savedPlan = await business(['plans', 'save', sessionId, '--allow-write'], { messageId: turn.message.id, city: '长沙' });
    assert.equal((await business(['plans', 'list', sessionId])).plans[0].id, savedPlan.id);
    const editedPlan = await business(['plans', 'update', sessionId, savedPlan.id, '--allow-write'], { revision: savedPlan.revision, notes: 'CLI 合成备注' });
    assert.equal(editedPlan.revision, 2);
    await business(['plans', 'update', sessionId, savedPlan.id, '--allow-write'], { revision: 1, notes: '过时修改不可覆盖' }, 409);
    await business(['sessions', 'new', '--allow-write']);
    await business(['sessions', 'resume', sessionId, '--allow-write']);
    await business(['sessions', 'update', sessionId, '--allow-write'], { archived: true });
    assert.equal(modelCalls, 2, 'session and plan operations must not call a model');
    console.log('PASS cli-business: real CLI → verified account → SQLite flight tool → PostgreSQL conversation/plan, revision conflict and history restore; model network fixture only');
    await pool.query(`UPDATE ${schema}.flight_mcp_users SET active = false`);
    assert.equal((await realFetch(`${origin}/api/account`, { headers: cliHeaders })).status, 403, 'account disablement applies immediately to CLI sessions');
    await business(['request', 'DELETE', '/account/cli-session', '--allow-write', '--allow-delete'], {}, 204);
    await pool.query(`UPDATE ${schema}.flight_mcp_users SET active = true`);
    assert.equal((await realFetch(`${origin}/api/account`, { headers: cliHeaders })).status, 401, 'CLI logout must revoke its server-side session');
    assert.equal((await account()).status, 200, 'revoking the CLI session must not log the browser out');
    const { login: deviceLogin } = require('../../scripts/flight-login.cjs');
    const cliOutput = [], cliErrors = [];
    const cliExit = await runCli(['--origin', origin, 'login', 'account', '--expect-json', JSON.stringify({ isAdmin: false })], {
      env: {}, stdin: '', fetch: realFetch, stdout: { write: text => cliOutput.push(text) }, stderr: { write: text => cliErrors.push(text) },
      login: (target, io) => deviceLogin(target, { ...io, openBrowser: async url => {
        await page.goto(url, { waitUntil: 'networkidle0' });
        await page.waitForFunction(() => document.querySelector('[data-testid="cli-approve"]'));
        assert.equal(await page.$eval('[data-testid="cli-approve"]', button => button.disabled), true);
        await page.screenshot({ path: resolve(__dirname, '../../.local/cli-authorize-desktop.png'), fullPage: true });
        await page.click('input[type="checkbox"]');
        await page.click('[data-testid="cli-approve"]');
        await page.waitForFunction(() => document.body.innerText.includes('CLI 已获授权'));
      } }),
    });
    assert.equal(cliExit, 0, 'the real CLI must complete browser authorization, account assertion and revocation');
    assert.equal(JSON.parse(cliOutput.join('')).data.email, first.body.email);
    assert(!cliErrors.join('').includes('access_token'));
    assert.equal((await account()).status, 200);
    await page.setViewport({ width: 390, height: 844 });
    await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth, { timeout: 3000 }).catch(async () => {
      const overflow = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(element => element.getBoundingClientRect().right > innerWidth + 1)
        .slice(0, 8).map(element => ({ tag: element.tagName, class: element.className, width: element.getBoundingClientRect().width })));
      throw new Error(`CLI approval mobile overflow: ${JSON.stringify(overflow)}`);
    });
    const deniedDevice = await (await realFetch(`${origin}/api/auth/device/code`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: 'flight-cli' }) })).json();
    await page.goto(`${deniedDevice.verification_uri}?user_code=${deniedDevice.user_code}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-testid="cli-deny"]');
    await page.screenshot({ path: resolve(__dirname, '../../.local/cli-authorize-mobile.png'), fullPage: true });
    await page.click('[data-testid="cli-deny"]');
    await page.waitForFunction(() => document.body.innerText.includes('已拒绝授权'));
    const deniedGrant = await realFetch(`${origin}/api/auth/device/token`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'flight-cli', device_code: deniedDevice.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) });
    assert.equal(deniedGrant.status, 400);
    assert.equal((await deniedGrant.json()).error, 'access_denied');
    const expiringDevice = await (await devicePost({ client_id: 'flight-cli' })).json();
    await page.evaluate(async code => { await fetch(`/api/auth/device?user_code=${encodeURIComponent(code)}`); }, expiringDevice.user_code);
    assert.equal(await post('/api/auth/device/approve', { userCode: expiringDevice.user_code }), 200);
    const expiring = await (await realFetch(`${origin}/api/auth/device/token`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'flight-cli', device_code: expiringDevice.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) })).json();
    assert.equal(typeof expiring.access_token, 'string');
    await pool.query(`UPDATE ${schema}.session SET "expiresAt" = now() - interval '1 second' WHERE token = $1`, [expiring.access_token]);
    assert.equal((await realFetch(`${origin}/api/account`, { headers: { authorization: `Bearer ${expiring.access_token}` } })).status, 401, 'expired CLI sessions are rejected');
    console.log('PASS cli-device: real browser approval/denial, code confirmation, short-lived independent session, CLI account assertion, expiry, role boundary and revocation');
    const queries = providerCalls.length;
    await page.reload({ waitUntil: 'networkidle0' });
    assert.deepEqual(await account(), first, 'Page reload must restore the persistent session');
    assert.equal(providerCalls.length, queries, 'Session restore must not call GitHub again');
    assert.equal(await page.evaluate(async () => (await fetch('/api/admin/mcp-users')).status), 403);
    const successCallback = lastCallback;
    const signOut = () => post('/api/auth/sign-out', {});
    assert.equal(await signOut(), 200);
    assert.equal((await account()).status, 401);
    const cookieHeader = `${sessionCookie.name}=${sessionCookie.value}`;
    assert.equal((await realFetch(`${api}/api/account`, { headers: { cookie: cookieHeader } })).status, 401, 'Logout must revoke the server-side session');
    await page.goto(successCallback, { waitUntil: 'networkidle0' });
    assert.equal((await account()).status, 401, 'Replaying a consumed callback must not authenticate');
    assert.equal(providerCalls.length, queries, 'Replay must be rejected before a token exchange');
    await login('success');
    assert.equal((await account()).status, 200);
    const rows = await pool.query(`SELECT COUNT(*)::int AS count FROM ${schema}."user"`);
    assert.equal(rows.rows[0].count, 1, 'Re-login must reuse the verified provider identity, not create a duplicate account');
    assert.equal(await signOut(), 200);
    await page.goto(`${origin}/#/cli-authorize?user_code=ABCD-EFGH`, { waitUntil: 'networkidle0' });
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction(() => document.body.innerText.includes('先登录，再回到此页核对验证码'));
    assert(new URL(page.url()).hash.includes('user_code=ABCD-EFGH'), 'the guest approval page must retain its device code');
    await page.goto(`${origin}/#/cli-authorize`, { waitUntil: 'networkidle0' });
    await page.waitForFunction(() => document.body.innerText.includes('验证码无效'));
    assert.deepEqual(networkErrors, [], 'No unexpected network requests or provider assertions');
    console.log('PASS oauth-success: real callback, verified private email, HttpOnly session, refresh, member authorization, logout revocation, replay rejection, and repeat login');
    console.log('BOUNDARY: GitHub network responses are simulated; production provider authorization requires a manual login only when auth integration or configuration changes');
  } finally {
    await browser?.close();
    if (previewServer) {
      const closed = once(previewServer.httpServer, 'close');
      previewServer.httpServer.close();
      await closed;
    }
    await app?.close();
    globalThis.fetch = realFetch;
    process.chdir(cwd);
    rmSync(fixtureDir, { recursive: true, force: true });
    try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await pool.end(); }
  }
}
check().catch(error => { console.error(error.message); process.exitCode = 1; });
