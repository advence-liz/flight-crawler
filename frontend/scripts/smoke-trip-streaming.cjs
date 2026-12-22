/* eslint-env node */
// Real Nest + React + browser; only provider network, auth and quota are local fixtures.
const assert = require('node:assert/strict');
const { createServer, request: httpRequest } = require('node:http');
const { once } = require('node:events');
const { mkdirSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const backend = createRequire(resolve(__dirname, '../../backend/package.json'));
(async () => {
  const { preview } = await import('vite');
  const { NestFactory } = backend('@nestjs/core');
  const { UnauthorizedException } = backend('@nestjs/common');
  const puppeteer = backend('puppeteer');
  let gate;
  let calls = 0;
  let reserves = 0;
  const provider = createServer(async (req, res) => {
    try {
      let body = ''; for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      calls++;
      const current = gate;
      current?.entered.resolve();
      if (current) await current.release.promise;
      const content = '## 出发信息\n\n请告诉我出发城市和出行日期，我会帮你查询航班。\n\n- **出发城市**\n- 出行日期\n\n| 信息 | 用途 |\n| --- | --- |\n| 城市 | 查询起点 |\n\n![不自动加载](https://example.test/tracker.png)';
      const lastMessage = input.messages.at(-1);
      if (lastMessage?.role === 'user' && String(lastMessage.content).includes('核算')) {
        const args = JSON.stringify({ startDate: '2026-12-24', endDate: '2026-12-27' });
        res.setHeader('content-type', 'text/event-stream');
        res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'deepseek-flash', choices: [{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'calendar-1', type: 'function', function: { name: 'get_travel_calendar', arguments: '' } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'deepseek-flash', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, 10) } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'deepseek-flash', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(10) } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'deepseek-flash', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      if (lastMessage?.role === 'tool') {
        res.setHeader('content-type', 'text/event-stream');
        res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'deepseek-flash', choices: [{ index: 0, delta: { content: '已核算请假天数。' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'deepseek-flash', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      if (input.stream) {
        res.setHeader('content-type', 'text/event-stream');
        for (const delta of [content.slice(0, 12), content.slice(12, 32), content.slice(32)]) res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'deepseek-flash', choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'deepseek-flash', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10 } })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 'fixture', model: 'deepseek-flash', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } }));
      }
    } catch (error) { res.writeHead(500).end(error.message); }
  }).listen(0, '127.0.0.1');
  let app, web, browser, gateway;
  let transportFault;
  let interruptedInput;
  let fallbackInput;
  let replayGets = 0;
  try {
    await once(provider, 'listening');
    Object.assign(process.env, { NODE_ENV: 'test', DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false', FLIGHT_IGNORE_ENV_FILE: 'true',
      SITE_AUTH_ENABLED: 'true', TRIP_AI_ENABLED: 'true', TRIP_AI_STREAMING_ENABLED: 'true', DEEPSEEK_API_KEY: 'fixture',
      DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_BASE_URL: `http://127.0.0.1:${provider.address().port}`, RENDER: '' });
    const { AppModule } = backend('./dist/app.module');
    const { SiteAuthService } = backend('./dist/modules/route/site-auth.service');
    const { FlightMcpQuota } = backend('./dist/modules/route/flight-mcp-quota');
    app = await NestFactory.create(AppModule, { logger: false }); app.setGlobalPrefix('api');
    process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = 'fixture';
    const quota = app.get(FlightMcpQuota);
    quota.readTripSettings = async () => undefined;
    quota.reserveChat = async () => { reserves++; return true; };
    app.get(SiteAuthService).user = async req => {
      if (req.headers.cookie !== 'trip-smoke=member') throw new UnauthorizedException();
      return { id: 'fixture-stream', name: 'Fixture', email: 'fixture@example.test', hasToken: false, isAdmin: false };
    };
    await app.listen(0, '127.0.0.1');
    const target = await app.getUrl();
    gateway = createServer((req, res) => {
      if (req.method === 'GET' && req.url.includes('/conversation/requests/')) replayGets++;
      const fault = req.url === '/api/routes/ai-trip/conversation/stream' ? transportFault : undefined;
      let requestBody = '';
      req.on('data', chunk => { requestBody += chunk; });
      if (fault === 'unsupported') {
        req.on('end', () => { fallbackInput = JSON.parse(requestBody); res.writeHead(501, { 'content-type': 'application/json' }).end('{}'); });
        return;
      }
      const upstream = httpRequest(target + req.url, { method: req.method, headers: req.headers }, response => {
        if (fault === 'truncated') {
          let body = ''; response.on('data', chunk => { body += chunk; });
          response.on('end', () => {
            assert.equal(response.statusCode, 200); assert.match(body, /"type":"result"/);
            interruptedInput = JSON.parse(requestBody);
            res.writeHead(200, { 'content-type': 'text/event-stream' }).end(body.split('\n\n')[0] + '\n\n');
          });
        } else { res.writeHead(response.statusCode, response.headers); response.pipe(res); }
      });
      upstream.on('error', error => { res.writeHead(502).end(error.message); }); req.pipe(upstream);
    }).listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    web = await preview({ root: resolve(__dirname, '..'), preview: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: `http://127.0.0.1:${gateway.address().port}` } } } });
    const origin = `http://127.0.0.1:${web.httpServer.address().port}`;
    const streamPath = '/api/routes/ai-trip/conversation/stream';
    assert.equal((await fetch(origin + streamPath, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
    browser = await puppeteer.launch({ headless: 'new', protocolTimeout: 20_000, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH });
    const page = await browser.newPage(); page.setDefaultTimeout(15_000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') console.error('Browser console:', message.text().slice(0, 600)); });
    await page.setViewport({ width: 1280, height: 800 });
    await page.setCookie({ name: 'trip-smoke', value: 'member', url: origin });
    await page.goto(`${origin}/#/guide`);
    await page.waitForSelector('button[aria-label="打开浮动行程助手"]');
    await page.click('button[aria-label="打开浮动行程助手"]');
    const composer = 'textarea[placeholder="说说你想怎么飞"]';
    await page.waitForFunction(selector => document.querySelector(selector) && !document.querySelector(selector).disabled, {}, composer);
    const send = async text => { await page.type(composer, text); await page.keyboard.press('Enter'); };
    const ready = async expected => page.waitForFunction((selector, count) => {
      const turns = document.querySelectorAll('[role=log] article');
      return !document.querySelector(selector)?.disabled && turns.length === count * 2 && turns[turns.length - 1]?.textContent.includes('请告诉我出发城市');
    }, {}, composer, expected);
    gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    await send('帮我规划一次出行');
    let timer;
    try { await Promise.race([gate.entered.promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('provider gate timeout')), 12_000); })]); }
    catch (error) { console.error('Browser fixture diagnostics:', await page.$eval('[data-testid=trip-workbench]', node => node.textContent)); throw error; }
    finally { clearTimeout(timer); }
    await page.waitForFunction(() => [...document.querySelectorAll('[role=status]')].some(node => node.textContent.includes('正在整理回答')));
    await page.waitForFunction(() => document.querySelector('[data-testid=trip-answer-state]')?.textContent.includes('生成中'));
    assert.equal(await page.$eval('[role=log] details', node => node.open), true);
    assert.equal(await page.$$eval('[data-testid=conversation-pane] h1', nodes => nodes.length), 0);
    assert.equal(calls, 1); assert.equal(reserves, 1);
    mkdirSync(resolve(__dirname, '../../.local'), { recursive: true });
    await page.screenshot({ path: resolve(__dirname, '../../.local/trip-streaming-desktop.png') });
    await page.click('button[aria-label="打开完整行程助手"]');
    await page.waitForFunction(() => location.hash === '#/trip-agent');
    assert.equal(await page.$$eval('[data-testid=trip-workbench]', nodes => nodes.length), 1);
    await page.click('button[aria-label="收起为浮动窗"]');
    gate.release.resolve(); gate = undefined; await ready(1);
    assert.equal(calls, 1); assert.equal(reserves, 1);
    assert.equal(await page.$eval('[data-testid=trip-answer-state]', node => node.textContent), '最终回答 · 对话已保存');
    assert.equal(await page.$eval('[role=log] details', node => node.open), false);
    assert.ok(await page.$('[role=log] h3')); assert.ok(await page.$('[role=log] strong')); assert.ok(await page.$('[role=log] table'));
    assert.equal(await page.$$eval('[role=log] img', nodes => nodes.length), 0);
    await page.click('button[aria-label="会话列表"]');
    await page.waitForSelector('[aria-label="当前会话管理"]');
    assert.match(await page.$eval('[aria-label="当前会话管理"]', node => node.textContent), /重命名.*归档会话/);
    await page.waitForFunction(() => {
      const button = document.querySelector('.ant-drawer-open .ant-drawer-close');
      const rect = button?.getBoundingClientRect(); return rect && rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
    });
    await page.click('.ant-drawer-open .ant-drawer-close');
    await page.waitForFunction(() => !document.querySelector('.ant-drawer-open'));
    console.log('PASS streaming browser: safe Markdown, partial/final states, collapsed actual process and compact floating management');
    transportFault = 'truncated';
    await send('连接中断后恢复这条回答'); await ready(2);
    transportFault = undefined;
    assert.ok(interruptedInput); assert.equal(calls, 2); assert.equal(reserves, 2); assert.equal(replayGets, 1);
    const turns = await page.evaluate(async () => (await (await fetch('/api/routes/ai-trip/conversation')).json()).turns);
    assert.equal(turns.filter(turn => turn.message.id === interruptedInput.id).length, 1);
    console.log('PASS streaming browser: truncated stream recovers persisted result with no duplicate model/reserve');
    transportFault = 'unsupported';
    await send('非流式兜底这条回答'); await ready(3);
    transportFault = undefined;
    assert.ok(fallbackInput); assert.equal(calls, 3); assert.equal(reserves, 3);
    const after = await page.evaluate(async () => (await (await fetch('/api/routes/ai-trip/conversation')).json()).turns);
    assert.equal(after.filter(turn => turn.message.id === fallbackInput.id).length, 1);
    assert.deepEqual(errors, []);
    await page.setViewport({ width: 390, height: 844 });
    await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
    await page.waitForFunction(() => { const rect = document.querySelector('[aria-label="浮动行程助手"]').getBoundingClientRect(); return rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight; });
    const mobile = await browser.newPage(); mobile.setDefaultTimeout(15_000);
    mobile.on('pageerror', error => errors.push(error.message));
    await mobile.setViewport({ width: 390, height: 844 });
    await mobile.goto(`${origin}/#/guide`);
    await mobile.waitForSelector('button[aria-label="打开浮动行程助手"]');
    await mobile.click('button[aria-label="打开浮动行程助手"]');
    await mobile.waitForFunction(selector => !!document.querySelector(selector) && !document.querySelector(selector).disabled, {}, composer);
    await mobile.waitForFunction(() => { const rect = document.querySelector('[aria-label="浮动行程助手"]').getBoundingClientRect(); return rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight; });
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await mobile.screenshot({ path: resolve(__dirname, '../../.local/trip-streaming-mobile.png'), captureBeyondViewport: false });
    assert.equal(calls, 3); assert.equal(reserves, 3); assert.deepEqual(errors, []);
    await mobile.close();
    console.log('PASS streaming browser: unsupported stream falls back once using same message ID; mobile fits');
    await page.setViewport({ width: 1280, height: 800 });
    await send('帮我核算 2026-12-24 到 2026-12-27 的请假天数');
    await page.waitForFunction(() => [...document.querySelectorAll('[role=log] article')].at(-1)?.textContent.includes('已核算请假天数'));
    const { timeline, open } = await page.evaluate(() => {
      const last = [...document.querySelectorAll('[role=log] article')].at(-1);
      return {
        timeline: [...(last?.querySelectorAll('details li') ?? [])].map(item => ({
          text: item.textContent, status: item.getAttribute('data-status'), outcome: item.getAttribute('data-outcome'),
        })),
        open: last?.querySelector('details')?.open,
      };
    });
    assert.ok(timeline.some(item => item.text.includes('核算请假日期') && item.text.includes('2026-12-24 至 2026-12-27')
      && item.status === 'completed' && item.outcome === 'ok'), JSON.stringify(timeline));
    assert.ok(timeline.some(item => item.text.includes('整理回答')));
    assert.equal(timeline.some(item => item.text.includes('查询航班快照')), false);
    assert.equal(open, false);
    assert.deepEqual(errors, []);
    console.log('PASS streaming browser: tool call timeline shows summary/outcome, suppresses duplicate phases and collapses when done');
  } finally {
    gate?.release.resolve(); await browser?.close(); await web?.close(); await app?.close();
    if (gateway) { gateway.closeAllConnections(); await new Promise(resolve => gateway.close(resolve)); }
    provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
