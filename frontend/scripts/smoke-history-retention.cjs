// Real Nest, Better Auth, PostgreSQL and Chrome; local mail/planning fixtures only.
const assert = require('node:assert/strict');
const { randomBytes, createHash, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { assertDisposableDatabase } = require('./regression-coverage.cjs');
const backend = createRequire(resolve(__dirname, '../../backend/package.json'));
const { Pool } = backend('pg');
(async () => {
  const connection = new URL(assertDisposableDatabase(process.env.TEST_TRIP_AI_DATABASE_URL));
  const pool = new Pool({ connectionString: connection.href, max: 2 });
  const schema = `history_browser_${randomBytes(6).toString('hex')}`; const delivered = new Map();
  let app, web, browser, fixture, account;
  try {
    await pool.query(`CREATE SCHEMA ${schema}`); connection.searchParams.set('options', `-c search_path=${schema}`);
    Object.assign(process.env, { NODE_ENV: 'test', DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false', FLIGHT_IGNORE_ENV_FILE: 'true',
      FLIGHT_MCP_QUOTA_DATABASE_URL: connection.href, TRIP_CHAT_DATABASE_URL: connection.href, TRIP_AI_BUDGET_DATABASE_URL: connection.href,
      SITE_ADMIN_EMAIL: 'admin@example.test', SITE_AUTH_ENABLED: 'true', SITE_AUTH_SECRET: randomBytes(32).toString('hex'), SITE_AUTH_EMAIL_DAILY_LIMIT: '5',
      TRIP_AI_ENABLED: 'false', HISTORY_RETENTION_ENABLED: 'true', HISTORY_RETENTION_DRY_RUN: 'false' });
    const { NestFactory } = backend('@nestjs/core'); app = await NestFactory.create(backend('./dist/app.module').AppModule, { logger: false });
    const { SiteAuthService } = backend('./dist/modules/route/site-auth.service'); const auth = app.get(SiteAuthService);
    app.use(auth.middleware); app.setGlobalPrefix('api'); await app.listen(0, '127.0.0.1');
    const { preview } = await import('vite'); web = await preview({ root: resolve(__dirname, '..'), preview: { host: '127.0.0.1', port: 0, proxy: { '/api': await app.getUrl() } } });
    const origin = `http://127.0.0.1:${web.httpServer.address().port}`; process.env.SITE_AUTH_ORIGIN = origin;
    auth.initialize(async (email, code) => delivered.set(email, code));
    const quota = app.get(backend('./dist/modules/route/flight-mcp-quota').FlightMcpQuota);
    const owner = await quota.create('History fixture admin', 'admin@example.test'); await quota.create('History fixture member', 'member@example.test');
    account = owner.id; const thread = createHash('sha256').update(`suixinfei-trip-conversation-v1:${account}`).digest('hex');
    let modelCalls = 0;
    const { TripConversationService } = backend('./dist/modules/route/trip-conversation.service');
    const { stepAgent } = backend('./dist/modules/route/trip-agent.fixture');
    fixture = new TripConversationService(stepAgent(async () => { modelCalls++; return { text: `合成回答${modelCalls}` }; }, async () => '合成摘要'));
    for (let n = 1; n <= 26; n++) await fixture.send(account, { id: `retained-${n}`, text: `合成问题${n}` }, async () => {});
    const session = (await fixture.page(account)).sessionId;
    await pool.query('UPDATE trip_chat.conversation_turns SET recorded_at=clock_timestamp() WHERE thread_id=$1', [thread]);
    await pool.query("UPDATE trip_chat.conversation_turns SET recorded_at=clock_timestamp()-interval '91 days' WHERE thread_id=$1 AND sequence<=8", [thread]);
    const { TripConversationHistory } = backend('./dist/modules/route/trip-conversation-history'); const history = new TripConversationHistory(pool);
    const expired = randomUUID();
    await history.save(thread, { traceSession: expired, historyCount: 4, traceTurn: 4, turns: Array.from({ length: 4 }, (_, n) => ({ message: { id: `expired-${n}`, text: '过期会话' }, reply: { text: '过期原文' } })) });
    await pool.query("UPDATE trip_chat.conversation_turns SET recorded_at=clock_timestamp()-interval '91 days' WHERE thread_id=$1 AND session_id=$2", [thread, expired]);
    await pool.query("UPDATE trip_chat.conversation_sessions SET value=value||'{\"title\":\"已过期测试会话\"}'::jsonb WHERE thread_id=$1 AND session_id=$2", [thread, expired]);
    await pool.query('UPDATE trip_chat.conversation_active SET session_id=$2 WHERE thread_id=$1', [thread, session]);
    const liveAgent = app.get(backend('./dist/modules/route/trip-agent.service').TripAgentService);
    liveAgent.chat = liveAgent.summarize = async () => { modelCalls++; throw new Error('Unexpected model during expiry/recovery'); };
    quota.readTripSettings = async () => ({ chat: true, dailyMessages: 20, prompt: false, tracing: false });
    app.get(backend('./dist/modules/route/deepseek-trip-model').DeepSeekTripModel).enabled = () => true;
    browser = await backend('puppeteer').launch({ headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH });
    const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.setViewport({ width: 1280, height: 900 }); await page.goto(origin + '/#/account', { waitUntil: 'networkidle0' });
    const api = (path, data) => page.evaluate(async (path, data) => { const response = await fetch('/api' + path, data === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
      return { status: response.status, body: await response.json().catch(() => ({})) }; }, path, data);
    assert.equal((await api('/admin/history-retention')).status, 401);
    const signin = async email => {
      assert.equal((await api('/auth/email-otp/send-verification-otp', { email, type: 'sign-in' })).status, 200);
      assert.equal((await api('/auth/sign-in/email-otp', { email, otp: delivered.get(email) })).status, 200);
    };
    await signin('member@example.test'); assert.equal((await api('/admin/history-retention', { mode: 'apply', confirm: 'expire-history' })).status, 403);
    await api('/auth/sign-out', {}); await signin('admin@example.test'); await page.reload({ waitUntil: 'networkidle0' });
    const policy = (await api('/admin/history-retention')).body; assert.equal(policy.days, 90); assert.equal(policy.checkpointConfiguredDays, 30); assert.equal(policy.recoveryEnabled, false);
    const raw = async () => Number((await pool.query("SELECT count(*) AS n FROM trip_chat.conversation_turns WHERE thread_id=$1 AND value->>'kind' IS DISTINCT FROM 'expired-trip-history-v1'", [thread])).rows[0].n);
    const before = await raw(); assert.equal(before, 30);
    const previewReport = await api('/admin/history-retention', { mode: 'preview' }); assert.equal(previewReport.status, 200); assert.equal(await raw(), before);
    const applied = await api('/admin/history-retention', { mode: 'apply', confirm: 'expire-history' }); assert.equal(applied.status, 200); assert.ok(applied.body.expiredTurns >= 12);
    assert.equal(await raw(), 18);
    const retained = await api(`/routes/ai-trip/conversation?sessionId=${session}`); assert.equal(retained.status, 200); assert.equal(retained.body.turns.length, 18);
    assert.equal(retained.body.turns[0].message.id, 'retained-9');
    const replay = await api('/routes/ai-trip/conversation', { id: 'retained-1', text: '合成问题1', sessionId: session });
    assert.equal(replay.status, 410, 'expired message replay must reject before quota/model'); assert.equal(replay.body.code, 'HISTORY_EXPIRED'); assert.equal(modelCalls, 26);
    await page.goto(origin + '/#/trip-agent', { waitUntil: 'networkidle0' });
    await page.waitForFunction(() => document.querySelector('[aria-label="行程助手对话"]')?.innerText.includes('合成回答26'));
    await page.waitForSelector('[aria-label="打开会话：已过期测试会话"]'); await page.click('[aria-label="打开会话：已过期测试会话"]');
    await page.waitForFunction(() => document.body.innerText.includes('原文已清理且暂不提供恢复'));
    assert.equal(await page.$eval('textarea[placeholder="说说你想怎么飞"]', element => element.disabled), true);
    await page.waitForNetworkIdle(); // The session-opening request holds the account lock until it finishes.
    assert.equal((await api(`/routes/ai-trip/conversations/${expired}/resume`, {})).status, 410, 'expired resume rejects after session loading completes');
    for (const width of [1280, 390, 320]) { await page.setViewport({ width, height: 900 });
      await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
      await page.screenshot({ path: resolve(__dirname, `../../.local/history-retention-browser-${width}.png`), captureBeyondViewport: false }); }
    await page.setViewport({ width: 1280, height: 900 });
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => !button.disabled && button.offsetWidth && button.textContent.replace(/\s/g, '') === '新对话'));
    await page.evaluate(() => [...document.querySelectorAll('button')].find(button => !button.disabled && button.offsetWidth && button.textContent.replace(/\s/g, '') === '新对话').click());
    await page.waitForFunction(() => !document.body.innerText.includes('原文已清理且暂不提供恢复') && !document.querySelector('textarea[placeholder="说说你想怎么飞"]').disabled);
    await page.type('textarea[placeholder="说说你想怎么飞"]', '新对话草稿'); assert.equal(modelCalls, 26); assert.deepEqual(errors, []);
    console.log('PASS 90-day history browser: genuine auth, real PG, preview/no mutation, expired payload cleanup, checkpoint setting30/recovery off, retained-history restore, expired-ID410/no new model, expired UI/read-only, new conversation, desktop/390/320 fit');
    console.log('BOUNDARY: mail/planning are local fixtures; no production data or paid model');
  } finally {
    await browser?.close(); if (web) await new Promise(done => web.httpServer.close(done)); await app?.close();
    if (fixture) { await fixture.reset(account, true).catch(() => {}); await fixture.onModuleDestroy(); }
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {}); await pool.end();
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
