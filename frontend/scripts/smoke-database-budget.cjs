// Real Nest/Better Auth/PG/Chrome; mail and planning responses are local fixtures only.
const assert = require('node:assert/strict');
const { randomBytes, createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { assertDisposableDatabase } = require('./regression-coverage.cjs');
const backend = createRequire(resolve(__dirname, '../../backend/package.json'));
const { Pool } = backend('pg');
(async () => {
  const connection = new URL(assertDisposableDatabase(process.env.TEST_TRIP_AI_DATABASE_URL));
  const pool = new Pool({ connectionString: connection.href, max: 2 });
  const schema = `budget_browser_${randomBytes(6).toString('hex')}`;
  const delivered = new Map();
  const account = `trip-regression:${Date.now()}:1`;
  const thread = createHash('sha256').update(`suixinfei-trip-conversation-v1:${account}`).digest('hex');
  let app, server, browser, fixture;
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    connection.searchParams.set('options', `-c search_path=${schema}`);
    Object.assign(process.env, { NODE_ENV: 'test', DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false', FLIGHT_IGNORE_ENV_FILE: 'true',
      FLIGHT_MCP_QUOTA_DATABASE_URL: connection.href, TRIP_CHAT_DATABASE_URL: connection.href, TRIP_AI_BUDGET_DATABASE_URL: connection.href,
      SITE_ADMIN_EMAIL: 'admin@example.test', SITE_AUTH_ENABLED: 'true', SITE_AUTH_SECRET: randomBytes(32).toString('hex'), SITE_AUTH_EMAIL_DAILY_LIMIT: '5',
      TRIP_AI_ENABLED: 'false', DATABASE_BUDGET_ENABLED: 'true', CHECKPOINT_PRUNING_ENABLED: 'true' });
    const { NestFactory } = backend('@nestjs/core');
    app = await NestFactory.create(backend('./dist/app.module').AppModule, { logger: false });
    const { SiteAuthService } = backend('./dist/modules/route/site-auth.service');
    const auth = app.get(SiteAuthService);
    app.use(auth.middleware); app.setGlobalPrefix('api'); await app.listen(0, '127.0.0.1');
    const { preview } = await import('vite');
    server = await preview({ root: resolve(__dirname, '..'), preview: { host: '127.0.0.1', port: 0, proxy: { '/api': await app.getUrl() } } });
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    process.env.SITE_AUTH_ORIGIN = origin; auth.initialize(async (email, code) => delivered.set(email, code));
    const store = app.get(backend('./dist/modules/route/flight-mcp-quota').FlightMcpQuota);
    await store.create('Fixture admin', 'admin@example.test'); await store.create('Fixture member', 'member@example.test');
    let modelCalls = 0;
    const { TripConversationService } = backend('./dist/modules/route/trip-conversation.service');
    const { stepAgent } = backend('./dist/modules/route/trip-agent.fixture');
    fixture = new TripConversationService(stepAgent(async () => { modelCalls++; return { text: '合成容量回答', criteria: { origin: '上海', card: '666' } }; }, async () => '合成摘要'));
    for (let n = 1; n <= 12; n++) await fixture.send(account, { id: `budget-${n}`, text: '合成容量检查' }, async () => {});
    const checkpointThread = createHash('sha256').update(`suixinfei-trip-conversation-session-v1:${thread}:${(await fixture.page(account)).sessionId}`).digest('hex');
    await pool.query(`UPDATE trip_chat.checkpoints SET checkpoint=jsonb_set(checkpoint,'{ts}','"2000-01-01T00:00:00.000Z"') WHERE thread_id=$1`, [checkpointThread]);
    const count = async () => Number((await pool.query('SELECT count(*) FROM trip_chat.checkpoints WHERE thread_id=$1', [checkpointThread])).rows[0].count);
    const before = await count(); assert.ok(before > 2);
    browser = await backend('puppeteer').launch({ headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH });
    const page = await browser.newPage(); const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewport({ width: 1280, height: 900 }); await page.goto(origin + '/#/account', { waitUntil: 'networkidle0' });
    const api = (path, data) => page.evaluate(async (path, data) => {
      const response = await fetch('/api' + path, data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    }, path, data);
    assert.equal((await api('/admin/database-budget')).status, 401);
    assert.equal((await api('/admin/database-budget/checkpoints', { mode: 'preview' })).status, 401);
    const signin = async email => {
      assert.equal((await api('/auth/email-otp/send-verification-otp', { email, type: 'sign-in' })).status, 200);
      assert.ok(delivered.get(email));
      assert.equal((await api('/auth/sign-in/email-otp', { email, otp: delivered.get(email) })).status, 200);
    };
    await signin('member@example.test'); assert.equal((await api('/admin/database-budget')).status, 403);
    assert.equal((await api('/admin/database-budget/checkpoints', { mode: 'apply', confirm: 'prune-checkpoints' })).status, 403);
    assert.equal((await api('/auth/sign-out', {})).status, 200); await signin('admin@example.test');
    await page.reload({ waitUntil: 'networkidle0' }); // Real API login changes cookies, not the mounted React session state.
    await page.goto(origin + '/#/database-budget', { waitUntil: 'networkidle0' });
    await page.waitForFunction(() => document.body.innerText.includes('当前存储：') && document.body.innerText.includes('占用最大的表'));
    const measured = (await api('/admin/database-budget')).body;
    assert.equal(measured.databases.length, 1); assert.equal(measured.databases[0].status, 'ok');
    assert.ok(measured.databases[0].bytes > 0); assert.deepEqual(measured.databases[0].roles, ['chat','usage','budget']);
    assert.equal(measured.platform.compute, 'unavailable'); assert.equal(measured.platform.egress, 'unavailable');
    assert.equal(await count(), before, 'GET must not prune');
    const click = label => page.evaluate(label => {
      const button = [...document.querySelectorAll('button')].find(button => !button.disabled && button.offsetWidth && button.textContent.replace(/\s/g,'') === label.replace(/\s/g,''));
      if (!button) throw new Error('Missing button ' + label); button.click();
    }, label);
    await click('预览清理'); await page.waitForFunction(() => document.body.innerText.includes('本次预览'));
    await page.waitForFunction(() => ['候选线程', '已检查 checkpoint', '批次上限暂缓'].every(text => document.body.innerText.includes(text)));
    assert.equal(await count(), before, 'preview must not prune');
    await click('确认执行清理'); await page.waitForSelector('.ant-modal-confirm-body');
    assert.equal(await count(), before, 'opening confirmation must not prune');
    const response = page.waitForResponse(response => response.request().method() === 'POST' && response.request().postData().includes('"mode":"apply"'));
    await click('确认删除'); assert.equal((await response).status(), 200);
    await page.waitForFunction(() => document.body.innerText.includes('执行结果'));
    assert.equal(await count(), 2, 'keep latest two checkpoint versions');
    assert.equal((await fixture.read(account)).turns.length, 12, 'full history survives'); assert.equal(modelCalls, 12, 'cleanup/recovery must not call model');
    await click('刷新'); await page.waitForFunction(() => document.body.innerText.includes('最后清理记录'));
    await page.waitForFunction(() => ['候选线程', '已检查 checkpoint', '格式异常', '不支持', '批次上限暂缓'].every(text => document.body.innerText.includes(text)));
    await page.screenshot({ path: resolve(__dirname, '../../.local/database-budget-browser-desktop.png') });
    for (const width of [390, 320]) {
      await page.setViewport({ width, height: 844 }); await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
      await page.screenshot({ path: resolve(__dirname, `../../.local/database-budget-browser-${width}.png`), captureBeyondViewport: false });
    }
    await page.setRequestInterception(true); let failed = false;
    page.on('request', request => {
      if (!failed && new URL(request.url()).pathname === '/api/admin/database-budget') { failed = true; void request.respond({ status: 503, contentType: 'application/json', body: '{"message":"fixture unavailable"}' }); }
      else void request.continue();
    });
    await click('刷新'); await page.waitForFunction(() => document.body.innerText.includes('数据库读取失败'));
    await click('刷新'); await page.waitForFunction(() => document.body.innerText.includes('当前存储：'));
    await api('/auth/sign-out', {}); await click('刷新'); await page.waitForFunction(() => location.hash.startsWith('#/account'));
    assert.deepEqual(errors, []);
    console.log('PASS database budget browser: genuine guest/member/admin sessions, actual PG size, no GET/preview deletes, confirmed pruning keeps latest checkpoints and full history, no extra model calls, error/retry/logout, desktop/390/320 layouts');
    console.log('BOUNDARY: local mail/model fixtures only; no production DB, paid model or forged application authentication');
  } finally {
    await browser?.close(); if (server) await new Promise(done => server.httpServer.close(done));
    await app?.close();
    if (fixture) { await fixture.reset(account, true).catch(() => {}); await fixture.onModuleDestroy(); }
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {}); await pool.end();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
