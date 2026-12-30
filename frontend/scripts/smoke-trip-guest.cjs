/* eslint-env node */
// Real Nest + React + Chrome + PostgreSQL + SQLite; only the model network is a local fixture.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { assertDisposableDatabase } = require('./regression-coverage.cjs');
const backend = createRequire(resolve(__dirname, '../../backend/package.json'));
const { Pool } = backend('pg');
const puppeteer = backend('puppeteer');

(async () => {
  const baseUrl = assertDisposableDatabase(process.env.TEST_TRIP_AI_DATABASE_URL);
  const pool = new Pool({ connectionString: baseUrl, connectionTimeoutMillis: 5000 });
  const schema = `guest_browser_${randomBytes(6).toString('hex')}`;
  const originalCwd = process.cwd();
  const fixtureDir = mkdtempSync(resolve(tmpdir(), 'flight-guest-browser-'));
  const nativeFetch = globalThis.fetch;
  const env = process.env;
  let app, web, browser, origin, provider;
  let calls = 0;
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    const connection = new URL(baseUrl);
    connection.searchParams.set('options', `-c search_path=${schema}`);
    process.chdir(fixtureDir);
    for (const key of Object.keys(env)) if (/^(SITE_AUTH_|SITE_ADMIN_|TRIP_|LANGFUSE_|OTEL_|DEEPSEEK_|FLIGHT_|DB_|CRAWLER_)/.test(key)) delete env[key];
    Object.assign(env, { NODE_ENV: 'test', FLIGHT_IGNORE_ENV_FILE: 'true', DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false',
      SITE_AUTH_ENABLED: 'true', SITE_AUTH_SECRET: randomBytes(32).toString('hex'), TRIP_AI_ENABLED: 'true',
      TRIP_AI_STREAMING_ENABLED: 'true', DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_MODEL: 'deepseek-flash',
      DEEPSEEK_BASE_URL: 'https://api.deepseek.com', RENDER: '', FLIGHT_MCP_QUOTA_DATABASE_URL: connection.href,
      TRIP_AI_BUDGET_DATABASE_URL: connection.href, TRIP_CHAT_DATABASE_URL: connection.href });
    provider = createServer(async (req, res) => {
      try {
        let body = '';
        for await (const chunk of req) body += chunk;
        const input = JSON.parse(body);
        calls++;
        const reply = '请告诉我出发城市和出行日期，我会帮你查找。';
        const usage = { prompt_tokens: 500, prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 400, completion_tokens: 20, total_tokens: 520 };
        if (input.stream) {
          res.setHeader('content-type', 'text/event-stream');
          for (const part of [reply.slice(0, 9), reply.slice(9)]) res.write(`data: ${JSON.stringify({ id: 'guest-fixture', choices: [{ index: 0, delta: { content: part }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: 'guest-fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
          res.end('data: [DONE]\n\n');
        } else {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ id: 'guest-fixture', usage, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: reply } }] }));
        }
      } catch (error) { res.writeHead(500).end(error.message); }
    }).listen(0, '127.0.0.1');
    await once(provider, 'listening');
    globalThis.fetch = (input, init) => {
      const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (target.origin === 'https://api.deepseek.com') return nativeFetch(`http://127.0.0.1:${provider.address().port}${target.pathname}${target.search}`, init);
      if (['127.0.0.1', 'localhost'].includes(target.hostname)) return nativeFetch(input, init);
      throw new Error('Unexpected external request in guest browser regression');
    };
    const { NestFactory } = backend('@nestjs/core');
    const { AppModule } = backend('./dist/app.module');
    app = await NestFactory.create(AppModule, { logger: false });
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    const { preview } = await import('vite');
    web = await preview({ root: resolve(__dirname, '..'), preview: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: await app.getUrl() } } } });
    origin = `http://127.0.0.1:${web.httpServer.address().port}`;
    env.SITE_AUTH_ORIGIN = origin;

    const status = await (await fetch(`${origin}/api/routes/ai-trip/status`)).json();
    assert.deepEqual(status, { enabled: true, chatEnabled: true, streamingEnabled: true, guestEnabled: true, guestDailyMessages: 20 });
    assert.equal((await fetch(`${origin}/api/routes/ai-trip/conversation`)).status, 401);
    assert.equal((await fetch(`${origin}/api/routes/ai-trip/guest/conversation`, { method: 'DELETE' })).status, 404);
    assert.equal((await fetch(`${origin}/api/routes/ai-trip/guest/plans`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404);

    browser = await puppeteer.launch({ headless: 'new', protocolTimeout: 20_000, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH });
    const page = await browser.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(`${origin}/#/guide`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('button[aria-label="打开游客行程助手"]');
    assert.ok(await page.$('button[aria-label="打开游客行程助手"] [data-testid="trip-mascot"]'), 'guest launcher must show the mascot');
    await page.click('button[aria-label="打开游客行程助手"]');
    const composer = 'textarea[placeholder="说说你想怎么飞"]';
    await page.waitForSelector(`${composer}:not([disabled])`);
    assert.ok(await page.$('[aria-label="游客行程助手"] header [data-testid="trip-mascot"]'), 'guest dialog header must show the mascot');
    await page.waitForFunction(() => document.body.innerText.includes('游客每天最多 20 次对话'));
    const guestRequestUrl = `${origin}/api/routes/ai-trip/guest/conversation`;
    const cookies = await page.cookies(guestRequestUrl);
    const guestCookie = cookies.find(cookie => cookie.name === 'sx_trip_guest');
    assert.ok(guestCookie, 'guest cookie missing');
    assert.equal(guestCookie.httpOnly, true);
    assert.match(guestCookie.sameSite, /lax/i);
    assert.equal(guestCookie.path, '/api/routes/ai-trip/guest');
    const guestId = guestCookie.value.split('.')[0];
    const send = async text => {
      await page.waitForSelector(`${composer}:not([disabled])`);
      await page.focus(composer);
      await page.$eval(composer, input => input.select());
      await page.keyboard.press('Backspace');
      await page.type(composer, text);
      await page.keyboard.press('Enter');
    };
    let streamRequestId;
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/api/routes/ai-trip/guest/conversation/stream')) {
        try { streamRequestId = JSON.parse(request.postData() || '{}').id; } catch { /* Ignore malformed probes. */ }
      }
    });
    const answered = count => page.waitForFunction((selector, expected) => {
      const turns = document.querySelectorAll('[role=log][aria-label="游客行程助手对话"] article');
      return !document.querySelector(selector)?.disabled && turns.length === expected * 2
        && turns[turns.length - 1]?.textContent.includes('请告诉我出发城市');
    }, {}, composer, count);
    await send('第一次游客提问');
    await answered(1);
    assert.equal(calls, 1);
    assert.match(await page.$eval('[data-testid=guest-trip-workbench]', node => node.textContent), /最终回答 · 游客临时对话/);
    assert.ok(streamRequestId, 'guest stream request id missing');
    const guestHeaders = { cookie: `sx_trip_guest=${guestCookie.value}` };
    const restored = await (await fetch(guestRequestUrl, { headers: guestHeaders })).json();
    assert.ok(restored.sessionId, 'guest conversation session missing');
    const replayUrl = `${origin}/api/routes/ai-trip/guest/conversation/requests/${streamRequestId}/stream?after=0&sessionId=${restored.sessionId}`;
    const replayResponse = await fetch(replayUrl, { headers: { ...guestHeaders, accept: 'text/event-stream' } });
    assert.equal(replayResponse.status, 200);
    assert.match(replayResponse.headers.get('content-type') || '', /text\/event-stream/);
    const replayFrames = (await replayResponse.text()).split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.slice(6)));
    assert.deepEqual(replayFrames.map(frame => frame.id), replayFrames.map((_, index) => index + 1));
    assert.ok(replayFrames.every(frame => frame.requestId === streamRequestId));
    assert.equal(replayFrames.at(-1).event.type, 'result');
    assert.match(replayFrames.at(-1).event.reply.text, /出发城市/);
    const unknownReplay = await fetch(`${origin}/api/routes/ai-trip/guest/conversation/requests/unknown/stream?sessionId=${restored.sessionId}`, { headers: guestHeaders });
    assert.equal(unknownReplay.status, 404);
    const tampered = `${guestCookie.value.slice(0, -1)}${guestCookie.value.endsWith('A') ? 'B' : 'A'}`;
    const foreignReplay = await fetch(replayUrl, { headers: { cookie: `sx_trip_guest=${tampered}` } });
    assert.equal(foreignReplay.status, 404);
    assert.equal(calls, 1, 'reading the guest journal must not call the model');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('button[aria-label="打开游客行程助手"]');
    await page.click('button[aria-label="打开游客行程助手"]');
    await page.waitForFunction(() => document.querySelector('[role=log][aria-label="游客行程助手对话"]')?.textContent.includes('第一次游客提问'));
    assert.equal(calls, 1, 'reloading temporary guest conversation must not call the model');
    assert.equal((await page.cookies(guestRequestUrl)).find(cookie => cookie.name === 'sx_trip_guest').value.split('.')[0], guestId);
    await page.waitForSelector(`${composer}:not([disabled])`);
    await send('第二次游客提问');
    await answered(2);
    assert.equal(calls, 2);
    const beijingDay = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
    await pool.query(`INSERT INTO ${schema}.flight_site_guest_daily_chat (guest_id, day, calls) VALUES ($1, $2, 20)
      ON CONFLICT (guest_id, day) DO UPDATE SET calls = 20`, [guestId, beijingDay]);
    await send('第三次游客提问');
    await page.waitForFunction(() => document.querySelector('[data-testid=guest-trip-workbench]')?.textContent.includes('游客今日 20 次体验额度已用完'));
    assert.equal(calls, 2, 'over-quota guest request must not call the model');
    console.log('PASS guest browser: signed cookie identity, temporary restore, 20-message quota boundary and over-quota message');

    const fresh = await browser.createBrowserContext();
    const freshPage = await fresh.newPage();
    freshPage.setDefaultTimeout(15_000);
    freshPage.on('pageerror', error => errors.push(error.message));
    try {
      await freshPage.goto(`${origin}/#/guide`, { waitUntil: 'domcontentloaded' });
      await freshPage.waitForSelector('button[aria-label="打开游客行程助手"]');
      await freshPage.click('button[aria-label="打开游客行程助手"]');
      await freshPage.waitForSelector(`${composer}:not([disabled])`);
      assert.doesNotMatch(await freshPage.$eval('[aria-label="游客行程助手对话"]', node => node.textContent), /第一次游客提问/);
      env.TRIP_AI_DAILY_LIMIT_CNY = '0';
      await freshPage.focus(composer);
      await freshPage.type(composer, '预算关闭测试');
      await freshPage.keyboard.press('Enter');
      await freshPage.waitForFunction(() => document.querySelector('[data-testid=guest-trip-workbench]')?.textContent.includes('今日 AI 额度不足'));
      assert.equal(calls, 2, 'global budget rejection must happen before any model call');
      await freshPage.setViewport({ width: 390, height: 844 });
      await freshPage.waitForFunction(() => {
        const window = document.querySelector('[aria-label="游客行程助手"]')?.getBoundingClientRect();
        return document.documentElement.scrollWidth <= innerWidth && window && window.left >= 0 && window.right <= innerWidth && window.bottom <= innerHeight;
      });
    } finally { await fresh.close(); }
    assert.deepEqual(errors, []);
    console.log('PASS guest browser: isolated fresh identity, global budget block, mobile fit');
  } finally {
    delete process.env.TRIP_AI_DAILY_LIMIT_CNY;
    await browser?.close(); await web?.close(); await app?.close();
    if (provider) { provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve)); }
    globalThis.fetch = nativeFetch;
    try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } catch { /* cleanup is best effort */ }
    await pool.end().catch(() => undefined);
    process.chdir(originalCwd);
    rmSync(fixtureDir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
