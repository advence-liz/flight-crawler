/* eslint-env node */
// Real Nest/React/Chrome/SQLite/PostgreSQL. Only identity and model network are local fixtures.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { mkdirSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { randomUUID } = require('node:crypto');
const { assertDisposableDatabase } = require('./regression-coverage.cjs');
const backend = createRequire(resolve(__dirname, '../../backend/package.json'));
(async () => {
  const database = assertDisposableDatabase(process.env.TEST_TRIP_AI_DATABASE_URL);
  const { preview } = await import('vite');
  const { NestFactory } = backend('@nestjs/core');
  const { UnauthorizedException } = backend('@nestjs/common');
  const puppeteer = backend('puppeteer');
  let calls = 0;
  const provider = createServer(async (req, res) => {
    try {
      let body = ''; for await (const chunk of req) body += chunk;
      const input = JSON.parse(body); calls++;
      const usage = { prompt_tokens: 500, prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 400, completion_tokens: 20, total_tokens: 520 };
      if (input.stream) {
        res.setHeader('content-type', 'text/event-stream');
        res.write(`data: ${JSON.stringify({ id: 'cost-fixture', choices: [{ index: 0, delta: { content: '请告诉我出发城市和日期。' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'cost-fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'cost-fixture', usage,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '请告诉我出发城市和日期。' } }] })); }
    } catch (error) { res.writeHead(500).end(error.message); }
  }).listen(0, '127.0.0.1');
  let app, web, browser;
  const nativeFetch = globalThis.fetch;
  try {
    await once(provider, 'listening');
    // Exercise official tariff/budget wiring without any external provider traffic.
    globalThis.fetch = (url, options) => {
      const target = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
      if (target.origin === 'https://api.deepseek.com') return nativeFetch(`http://127.0.0.1:${provider.address().port}${target.pathname}${target.search}`, options);
      if (target.hostname === '127.0.0.1') return nativeFetch(url, options);
      throw new Error('Unexpected external request in local cost regression');
    };
    Object.assign(process.env, { NODE_ENV: 'test', DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false', FLIGHT_IGNORE_ENV_FILE: 'true',
      SITE_AUTH_ENABLED: 'true', TRIP_AI_ENABLED: 'true', TRIP_AI_STREAMING_ENABLED: 'true', DEEPSEEK_API_KEY: 'fixture',
      DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_BASE_URL: 'https://api.deepseek.com', RENDER: '',
      FLIGHT_MCP_QUOTA_DATABASE_URL: database, TRIP_AI_BUDGET_DATABASE_URL: database, TRIP_CHAT_DATABASE_URL: database });
    const { AppModule } = backend('./dist/app.module');
    const { SiteAuthService } = backend('./dist/modules/route/site-auth.service');
    const { FlightMcpQuota } = backend('./dist/modules/route/flight-mcp-quota');
    app = await NestFactory.create(AppModule, { logger: false }); app.setGlobalPrefix('api');
    const quota = app.get(FlightMcpQuota);
    quota.readTripSettings = async () => ({ chat: true, dailyMessages: 20, prompt: false, tracing: false });
    const user = await quota.create('Cost UI Fixture', `cost-${randomUUID()}@example.test`);
    assert.ok(user?.id);
    const adminId = randomUUID();
    app.get(SiteAuthService).user = async req => {
      const cookies = (req.headers.cookie ?? '').split(';').map(value => value.trim());
      const isAdmin = cookies.includes('cost-ui=admin');
      if (!isAdmin && !cookies.includes('cost-ui=member')) { console.error('Fixture identity missing:', req.path, cookies.map(value => value.split('=')[0])); throw new UnauthorizedException(); }
      return { id: isAdmin ? adminId : user.id, name: isAdmin ? 'Admin Fixture' : 'Cost UI Fixture',
        email: 'fixture@example.test', hasToken: false, mcpEnabled: false, isAdmin };
    };
    await app.listen(0, '127.0.0.1');
    web = await preview({ root: resolve(__dirname, '..'), preview: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: await app.getUrl() } } } });
    const origin = `http://127.0.0.1:${web.httpServer.address().port}`;
    const request = (path, role = 'member', method = 'GET', data) => fetch(origin + '/api/routes/ai-trip/' + path, { method,
      headers: { ...(role ? { cookie: `cost-ui=${role}` } : {}), ...(data ? { 'content-type': 'application/json' } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}) });
    assert.equal((await request('costs', '')).status, 401);
    assert.equal((await request('costs')).status, 403);
    const firstInput = { id: randomUUID(), text: '合成出行需求', sessionId: null };
    const firstResponse = await request('conversation', 'member', 'POST', firstInput);
    assert.equal(firstResponse.status, 200); const first = await firstResponse.json();
    assert.equal(JSON.stringify(first).includes('NanoCny'), false); assert.equal(Object.hasOwn(first.reply, 'cost'), false);
    const secondInput = { id: randomUUID(), text: '合成后续问题', sessionId: first.sessionId };
    const stream = await request('conversation/stream', 'member', 'POST', secondInput);
    assert.equal(stream.status, 200); const streamed = await stream.text();
    assert.match(streamed, /"type":"result"/); assert.doesNotMatch(streamed, /NanoCny|"cost"/);
    assert.equal((await request('conversation', 'member', 'POST', firstInput)).status, 200);
    assert.equal(calls, 2, 'same-ID replay never adds a model attempt');
    const history = await (await request('conversation')).json();
    assert.doesNotMatch(JSON.stringify(history), /NanoCny|"cost"/);
    const result = await request('costs', 'admin'); assert.equal(result.status, 200);
    const costs = await result.json();
    const own = costs.users.find(row => row.userId === user.id);
    assert.ok(own, 'authenticated fixture user must have attributed question costs'); assert.equal(own.questionCount, 2); assert.equal(own.settledQuestionCount, 2);
    assert.equal(own.totalAccountedNanoCny, 964000 * 2);
    assert.ok([482000 * 2, 964000 * 2].includes(own.totalEstimatedNanoCny));
    assert.equal(own.averageEstimatedNanoCny, own.totalEstimatedNanoCny / 2);
    const rows = costs.questions.filter(row => row.userId === user.id);
    assert.equal(rows.length, 2); assert.ok(rows.every(row => row.cost.attempts === 1 && row.source === 'user'));
    console.log('PASS costs API: real ledger aggregation, same-ID replay, user dimension, admin-only access, no monetary chat/SSE/history fields');
    browser = await puppeteer.launch({ headless: 'new', executablePath: process.env.PUPPETEER_EXECUTABLE_PATH });
    const page = await browser.newPage(); page.setDefaultTimeout(15_000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.setViewport({ width: 1280, height: 900 });
    await page.setCookie({ name: 'cost-ui', value: 'admin', url: origin });
    await page.goto(`${origin}/#/ai-settings`);
    await page.waitForFunction(() => document.body.textContent.includes('统计窗口内每个问题的费用'));
    await page.waitForFunction(() => document.body.textContent.includes('真实用户整体') && document.body.textContent.includes('回归测试（单列）'));
    mkdirSync(resolve(__dirname, '../../.local'), { recursive: true });
    await page.screenshot({ path: resolve(__dirname, '../../.local/question-cost-admin-desktop.png'), fullPage: true });
    await page.setViewport({ width: 390, height: 844 });
    await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
    await page.screenshot({ path: resolve(__dirname, '../../.local/question-cost-admin-mobile.png'), fullPage: true });
    await page.goto(`${origin}/#/user-management`);
    await page.waitForFunction(() => document.body.textContent.includes('Cost UI Fixture') && document.body.textContent.includes('近7天 2 个问题'));
    await page.setCookie({ name: 'cost-ui', value: 'member', url: origin });
    await page.goto(`${origin}/#/ai-settings`); await page.reload(); await page.waitForFunction(() => location.hash === '#/destination');
    assert.doesNotMatch(await page.$eval('body', node => node.textContent), /平均每题|已知费用|近 7 天模型成本/);
    await page.goto(`${origin}/#/trip-agent`);
    await page.waitForSelector('[data-testid=trip-workbench]');
    try { await page.waitForFunction(() => document.body.textContent.includes('合成后续问题')); }
    catch (error) { console.error('Ordinary UI diagnostics:', await page.$eval('[data-testid=trip-workbench]', node => node.textContent)); throw error; }
    assert.doesNotMatch(await page.$eval('[data-testid=trip-workbench]', node => node.textContent), /¥|本次估算|模型成本/);
    assert.deepEqual(errors, []); assert.equal(calls, 2);
    console.log('PASS costs browser: admin global/user/question views, named roster costs and mobile fit; ordinary users see no financial data');
  } finally {
    await browser?.close(); await web?.close(); await app?.close(); globalThis.fetch = nativeFetch; provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
