// Real Nest + Better Auth + PostgreSQL + Chrome; only GitHub network responses are synthetic.
// No provider overrides, test logins, or bypass routes are added to the app.
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { assertDisposableDatabase } = require('./regression-coverage.cjs');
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
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    connection.searchParams.set('options', `-c search_path=${schema}`);
    // Remove inherited service credentials: the fixture must never contact production or a model.
    for (const name of Object.keys(process.env)) {
      if (/^(SITE_AUTH_|SITE_ADMIN_|TRIP_|LANGFUSE_|OTEL_|DEEPSEEK_|FLIGHT_|DB_|CRAWLER_)/.test(name)) delete process.env[name];
    }
    // Better Auth deliberately skips origin validation in NODE_ENV=test; exercise its real guards instead.
    Object.assign(process.env, { NODE_ENV: 'development', DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false', TRIP_AI_ENABLED: 'false',
      FLIGHT_MCP_QUOTA_DATABASE_URL: connection.href, SITE_AUTH_ENABLED: 'true', SITE_AUTH_SECRET: randomBytes(32).toString('hex'),
      SITE_AUTH_GITHUB_CLIENT_ID: clientId, SITE_AUTH_GITHUB_CLIENT_SECRET: clientSecret });
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if ([origin, api].includes(url.origin)) return realFetch(input, init);
      const endpoint = `${url.origin}${url.pathname}`;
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
    async function login(mode) {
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
    }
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
