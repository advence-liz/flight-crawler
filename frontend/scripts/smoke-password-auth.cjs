/* eslint-env node */
// Real Nest, Better Auth, PostgreSQL and browser; GitHub and one model response are local network fixtures.
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { mkdtempSync, mkdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { assertDisposableDatabase } = require('./regression-coverage.cjs');
const backend = createRequire(resolve(__dirname, '../../backend/package.json'));
(async () => {
  const { Pool } = backend('pg');
  const connection = new URL(assertDisposableDatabase(process.env.TEST_TRIP_AI_DATABASE_URL));
  const pool = new Pool({ connectionString: connection.href, connectionTimeoutMillis: 5000 });
  const schema = `password_browser_${randomBytes(6).toString('hex')}`;
  const originalCwd = process.cwd();
  const fixtureDir = mkdtempSync(resolve(tmpdir(), 'flight-password-browser-'));
  const realFetch = globalThis.fetch;
  let app, web, browser, origin, api;
  const codes = new Map(), tokens = new Set();
  const email = 'password-fixture@example.test';
  const password = 'fixture-password-initial';
  const newPassword = 'fixture-password-recovered';
  const githubPassword = 'fixture-password-github';
  const clientId = 'password-github-fixture', clientSecret = randomBytes(32).toString('hex');
  const unexpected = [];
  let modelCalls = 0;
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    connection.searchParams.set('options', `-c search_path=${schema}`);
    process.chdir(fixtureDir);
    for (const key of Object.keys(process.env)) if (/^(SITE_AUTH_|SITE_ADMIN_|TRIP_|LANGFUSE_|OTEL_|DEEPSEEK_|FLIGHT_|DB_|CRAWLER_)/.test(key)) delete process.env[key];
    Object.assign(process.env, { NODE_ENV: 'development', FLIGHT_IGNORE_ENV_FILE: 'true', DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false', TRIP_AI_ENABLED: 'true', TRIP_AI_STREAMING_ENABLED: 'false', RENDER: '',
      DEEPSEEK_API_KEY: 'local-password-test-fixture', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1', DEEPSEEK_MODEL: 'deepseek-flash', TRIP_CHAT_DATABASE_URL: connection.href,
      FLIGHT_MCP_ENABLED: 'true', FLIGHT_MCP_QUOTA_DATABASE_URL: connection.href, SITE_AUTH_ENABLED: 'true', SITE_AUTH_SECRET: randomBytes(32).toString('hex'),
      SITE_ADMIN_EMAIL: email, SITE_AUTH_GITHUB_CLIENT_ID: clientId, SITE_AUTH_GITHUB_CLIENT_SECRET: clientSecret });
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init); const url = new URL(request.url);
      if ([origin, api].includes(url.origin)) return realFetch(input, init);
      if (url.origin === 'http://127.0.0.1:1' && url.pathname === '/chat/completions') {
        modelCalls++;
        return Response.json({ id: 'local-password-fixture', model: 'deepseek-flash', usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '请补充出行日期，我会帮你比较路线。' } }] });
      }
      if (url.origin === 'https://github.com' && url.pathname === '/login/oauth/access_token') {
        const body = await request.text();
        const form = request.headers.get('content-type')?.includes('json') ? new URLSearchParams(JSON.parse(body)) : new URLSearchParams(body);
        const entry = codes.get(form.get('code')); assert(entry, 'Only fixture-issued authorization codes may exchange');
        assert.equal(form.get('redirect_uri'), `${origin}/api/auth/callback/github`);
        assert.equal(createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url'), entry.challenge, 'PKCE must bind the actual authorization request');
        codes.delete(form.get('code'));
        const token = randomBytes(32).toString('hex'); tokens.add(token);
        return Response.json({ access_token: token, token_type: 'bearer', scope: 'read:user,user:email' });
      }
      if (url.origin === 'https://api.github.com' && ['/user', '/user/emails'].includes(url.pathname)) {
        assert(tokens.has(request.headers.get('authorization')?.replace(/^Bearer /i, '')), 'Provider queries require exchanged fixture token');
        return Response.json(url.pathname === '/user' ? { id: 99111, login: 'password-fixture', name: 'Password Fixture', email: null, avatar_url: null }
          : [{ email, primary: true, verified: true }]);
      }
      unexpected.push(url.origin + url.pathname); throw new Error('External network blocked by password fixture');
    };
    const { NestFactory } = backend('@nestjs/core');
    const { AppModule } = backend('./dist/app.module');
    const { SiteAuthService } = backend('./dist/modules/route/site-auth.service');
    app = await NestFactory.create(AppModule, { logger: false });
    const auth = app.get(SiteAuthService); app.use(auth.middleware); app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1'); api = await app.getUrl();
    const { preview } = await import('vite');
    web = await preview({ root: resolve(__dirname, '..'), preview: { host: '127.0.0.1', port: 0, proxy: { '/api': api } } });
    origin = `http://127.0.0.1:${web.httpServer.address().port}`;
    process.env.SITE_AUTH_ORIGIN = origin; auth.initialize();
    browser = await backend('puppeteer').launch({ headless: 'new', executablePath: process.env.PUPPETEER_EXECUTABLE_PATH });
    const page = await browser.newPage(); page.setDefaultTimeout(15_000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.setRequestInterception(true);
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === origin || url.protocol === 'data:') { void request.continue(); return; }
      if (url.origin === 'https://github.com' && url.pathname === '/login/oauth/authorize') {
        assert.equal(url.searchParams.get('client_id'), clientId);
        assert.equal(url.searchParams.get('redirect_uri'), `${origin}/api/auth/callback/github`);
        assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
        const code = randomBytes(24).toString('hex'); codes.set(code, { challenge: url.searchParams.get('code_challenge') });
        const callback = new URL(url.searchParams.get('redirect_uri')); callback.searchParams.set('code', code); callback.searchParams.set('state', url.searchParams.get('state'));
        void request.respond({ status: 302, headers: { location: callback.href } }); return;
      }
      unexpected.push(url.origin + url.pathname); void request.abort();
    });
    const visible = text => page.waitForFunction(value => document.body.innerText.includes(value), {}, text);
    const click = label => page.waitForFunction(value => {
      const button = [...document.querySelectorAll('button')].find(node => node.offsetWidth && !node.disabled && node.textContent.trim().replace(/\s/g, '') === value.replace(/\s/g, ''));
      if (!button) return false; button.click(); return true;
    }, {}, label);
    const fill = async (label, value) => { const selector = `input[aria-label="${label}"]`; await page.waitForSelector(selector, { visible: true }); await page.click(selector, { clickCount: 3 }); await page.type(selector, value); };
    const pageApi = (path, method = 'GET', body) => page.evaluate(async ({ path, method, body }) => {
      const response = await fetch(`/api${path}`, { method, ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
      return { status: response.status, data: await response.json().catch(() => ({})) };
    }, { path, method, body });
    const takeCodes = async () => {
      try { await page.waitForSelector('textarea[aria-label="账号恢复码"]'); }
      catch (error) { console.error('Password UI errors:', await page.$$eval('.ant-alert-message, .ant-form-item-explain-error', nodes => nodes.map(node => node.textContent))); throw error; }
      const value = await page.$eval('textarea[aria-label="账号恢复码"]', node => node.value); const result = value.split('\n'); assert.equal(result.length, 5); assert.equal(new Set(result).size, 5);
      await click('我已保存，关闭'); await page.waitForSelector('textarea[aria-label="账号恢复码"]', { hidden: true }); await page.waitForSelector('[role="dialog"]', { hidden: true }); return result;
    };
    await page.setViewport({ width: 1280, height: 900 }); await page.goto(origin + '/#/account', { waitUntil: 'domcontentloaded' });
    await visible('使用 GitHub 登录');
    assert.equal(await page.$eval('#password-login', node => node.hidden), true, 'password alternative starts collapsed');
    mkdirSync(resolve(__dirname, '../../.local'), { recursive: true });
    await page.screenshot({ path: resolve(__dirname, '../../.local/password-methods-desktop.png') });
    await click('邮箱与密码登录 / 注册 / 找回'); await visible('使用密码登录');
    await page.screenshot({ path: resolve(__dirname, '../../.local/password-login-desktop.png') });
    await fill('密码账号邮箱', email); await fill('登录密码', password); await click('使用密码登录');
    await visible('邮箱或密码不正确，请重试。');
    await page.screenshot({ path: resolve(__dirname, '../../.local/password-login-error.png') });
    await click('注册账号'); await fill('密码账号邮箱', email); await fill('显示名称', '密码测试员'); await fill('注册密码', password); await click('注册并保存恢复码');
    const recovery = await takeCodes(); await visible('我的账号'); await visible('邮箱尚未验证');
    assert.equal((await pageApi('/account')).data.isAdmin, false, 'Unverified claimed admin email must not inherit admin');
    assert.equal((await pageApi('/admin/ai-settings')).status, 403);
    const before = (await pool.query(`SELECT id, site_user_id FROM ${schema}.flight_mcp_users`)).rows; assert.equal(before.length, 1);
    const memoId = randomBytes(16).toString('hex');
    const memo = await pageApi('/routes/ai-trip/conversation', 'POST', { id: memoId, text: '帮我规划一次上海出发的旅行', sessionId: null });
    assert.equal(memo.status, 200, `Memo fixture: HTTP ${memo.status}; ${memo.data.message ?? 'no error detail'}; modelCalls=${modelCalls}; blocked=${unexpected.join(',')}`); assert.equal(modelCalls, 1);
    const assertMemoPreserved = async () => {
      const page = await pageApi('/routes/ai-trip/conversation'); assert.equal(page.status, 200);
      assert.equal(page.data.sessionId, memo.data.sessionId); assert.equal(page.data.turns.filter(turn => turn.message.id === memoId).length, 1);
      assert.equal(modelCalls, 1, 'Password recovery must not rerun a model or erase existing conversation');
    };
    const mcp = await pageApi('/account/mcp/token', 'POST', {}); assert.equal(mcp.status, 201); const oldMcpToken = mcp.data.token;
    const context = await browser.createBrowserContext(); const other = await context.newPage();
    await other.goto(origin + '/#/account', { waitUntil: 'domcontentloaded' });
    await other.waitForSelector('button[aria-controls="password-login"]', { visible: true });
    await other.click('button[aria-controls="password-login"]');
    await other.waitForSelector('input[aria-label="登录密码"]', { visible: true });
    await other.type('input[aria-label="密码账号邮箱"]', email); await other.type('input[aria-label="登录密码"]', password);
    await other.click('button[type="submit"]'); await other.waitForFunction(() => document.body.innerText.includes('我的账号'));
    const deviceResponse = await realFetch(origin + '/api/auth/device/code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: 'flight-cli' }) });
    assert.equal(deviceResponse.status, 200); const device = await deviceResponse.json();
    assert.equal((await pageApi(`/auth/device?user_code=${encodeURIComponent(device.user_code)}`)).status, 200);
    assert.equal((await pageApi('/auth/device/approve', 'POST', { userCode: device.user_code })).status, 200);
    await click('退出登录'); await visible('使用 GitHub 登录'); await click('邮箱与密码登录 / 注册 / 找回'); await visible('使用密码登录'); await click('找回密码');
    await fill('密码账号邮箱', email); await fill('一次性恢复码', recovery[0]); await fill('新密码', newPassword); await fill('确认新密码', newPassword); await click('使用恢复码重置密码');
    const replacement = await takeCodes(); assert.notDeepEqual(replacement, recovery);
    assert.equal((await pageApi('/account')).status, 401, 'Reset must not automatically authenticate');
    assert.equal(await other.evaluate(async () => (await fetch('/api/account')).status), 401, 'All old browser sessions must be revoked');
    const exchange = await realFetch(origin + '/api/auth/device/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: 'flight-cli', device_code: device.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) }); assert.ok(exchange.status >= 400, 'Unredeemed approved grant must be revoked');
    const oldToken = await realFetch(origin + '/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${oldMcpToken}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }); assert.equal(oldToken.status, 401);
    assert.ok((await pageApi('/auth/sign-in/email', 'POST', { email, password })).status >= 400);
    assert.ok((await pageApi('/auth/password/reset', 'POST', { email, code: recovery[1], newPassword: password })).status >= 400, 'All old codes must be invalidated');
    await fill('密码账号邮箱', email); await fill('登录密码', newPassword); await click('使用密码登录'); await visible('我的账号'); await assertMemoPreserved();
    const afterCodeReset = (await pageApi('/account')).data; assert.equal(afterCodeReset.emailVerified, false); assert.equal(afterCodeReset.isAdmin, false);
    await fill('当前密码', newPassword); await click('重新生成恢复码'); const rotated = await takeCodes(); assert.notDeepEqual(rotated, replacement);
    console.log('PASS password browser: genuine signup/login, one-time codes, unverified admin denial, reset revokes old sessions/MCP/approved CLI grant and all codes');
    await click('退出登录'); await visible('使用 GitHub 登录'); await click('邮箱与密码登录 / 注册 / 找回'); await visible('使用密码登录'); await click('找回密码');
    await fill('GitHub 找回邮箱', email); await click('用 GitHub 已验证邮箱找回');
    await visible('确认找回账号'); await visible('不会合并其他用户'); assert.equal((await pageApi('/account')).status, 401, 'GitHub proof must not sign in');
    await fill('新密码', githubPassword); await fill('确认新密码', githubPassword); await click('确认重置密码并绑定 GitHub'); await takeCodes();
    assert.equal((await pageApi('/account')).status, 401);
    await fill('密码账号邮箱', email); await fill('登录密码', githubPassword); await click('使用密码登录'); await visible('我的账号');
    const verified = (await pageApi('/account')).data; assert.equal(verified.emailVerified, true); assert.equal(verified.isAdmin, true); await assertMemoPreserved();
    const after = (await pool.query(`SELECT id, site_user_id FROM ${schema}.flight_mcp_users`)).rows; assert.deepEqual(after, before, 'Recovery must preserve account/business identity');
    await click('退出登录'); await visible('使用 GitHub 登录'); await click('使用 GitHub 登录'); await visible('我的账号');
    assert.equal((await pageApi('/account')).data.email, email, 'Existing GitHub login must remain usable');
    await context.close(); await click('退出登录'); await visible('使用 GitHub 登录'); await click('邮箱与密码登录 / 注册 / 找回'); await visible('使用密码登录');
    for (const width of [390, 320]) { await page.setViewport({ width, height: 844 }); await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth); }
    await page.screenshot({ path: resolve(__dirname, '../../.local/password-login-mobile.png'), captureBeyondViewport: false });
    assert.deepEqual(errors, []); assert.deepEqual(unexpected, []); assert.equal(modelCalls, 1);
    console.log('PASS password browser: explicit verified-GitHub proof then confirmation/new login, stable identity and preserved conversation, retained GitHub signin, desktop/390/320 mobile fit');
    console.log('BOUNDARY: GitHub network and one model response are local fixtures; real production provider ownership recovery is not verified and no production/paid-model calls occurred');
  } finally {
    globalThis.fetch = realFetch; await browser?.close(); await web?.close(); await app?.close();
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {}); await pool.end();
    process.chdir(originalCwd); rmSync(fixtureDir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error.stack ?? error.message); process.exitCode = 1; });
