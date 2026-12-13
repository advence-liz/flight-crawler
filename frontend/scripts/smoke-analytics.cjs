const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const backend = createRequire(resolve(__dirname, '../../backend/package.json'));
const puppeteer = backend('puppeteer');

(async () => {
  const { preview } = await import('vite');
  const server = await preview({ root: resolve(__dirname, '..'), preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  let browser; let isAdmin = true; let guest = false; let fail = false; let disabled = false; const summaries = []; const events = []; let pageviews = 0;
  try {
    browser = await puppeteer.launch({ headless: 'new', executablePath: process.env.PUPPETEER_EXECUTABLE_PATH });
    const page = await browser.newPage(); page.setDefaultTimeout(8000);
    await page.setRequestInterception(true);
    page.on('request', req => {
      const url = new URL(req.url()); const path = url.pathname;
      if (!path.startsWith('/api/')) {
        if (url.hostname === 'analytics.example.test') {
          void fetch(`${origin}${path}${url.search}`).then(async response => req.respond({
            status: response.status, contentType: response.headers.get('content-type') || 'text/plain', body: Buffer.from(await response.arrayBuffer()),
          }));
        } else void req.continue();
        return;
      }
      const json = (status, body) => void req.respond({ status, contentType: 'application/json', body: body && JSON.stringify(body) });
      if (path === '/api/account/status') return json(200, { github: true, google: false, email: false });
      if (path === '/api/account') return guest ? json(401, {}) : json(200, { name: '测试管理员', email: 'admin@example.test', isAdmin, hasToken: false });
      if (path === '/api/routes/ai-trip/status') return json(200, { chatEnabled: false });
      if (path === '/api/analytics/pageview') { pageviews++; events.push(JSON.parse(req.postData())); return json(204); }
      if (path === '/api/analytics/summary') {
        summaries.push(req.url());
        if (fail) return json(503, { code: disabled ? 'ANALYTICS_DISABLED' : 'ANALYTICS_UNAVAILABLE' });
        return json(200, { startDate: url.searchParams.get('startDate'), endDate: url.searchParams.get('endDate'),
          timezone: 'Asia/Shanghai', pv: 12, uv: 3, daily: [{ date: url.searchParams.get('endDate'), pv: 12, uv: 3 }],
          pages: [{ path: '/guide', pv: 12, uv: 3 }], sources: [{ referrer: 'search.example.test', pv: 4, uv: 2 }, { referrer: '', pv: 8, uv: 3 }] });
      }
      return json(503, {});
    });
    const visible = text => page.waitForFunction(label => document.body.innerText.includes(label), {}, text);
    const clickButton = text => page.evaluate(label => [...document.querySelectorAll('button')].find(button => button.textContent.replace(/\s/g, '') === label.replace(/\s/g, ''))?.click(), text);
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`${origin}/#/analytics`, { waitUntil: 'domcontentloaded' });
    await visible('PV 12'); await visible('UV 3'); await visible('search.example.test');
    assert.equal(summaries.length, 1, 'one summary request after verified admin role');
    assert.equal(pageviews, 0, 'development host and admin route never send pageviews');
    const query = new URL(summaries[0]).searchParams;
    assert.match(query.get('startDate'), /^\d{4}-\d{2}-\d{2}$/);
    assert.match(query.get('endDate'), /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewport({ width: 390, height: 844 });
    await page.waitForSelector('[aria-label="打开导航菜单"]', { visible: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'mobile has no horizontal page overflow');
    if (process.env.ANALYTICS_SCREENSHOT) await page.screenshot({ path: process.env.ANALYTICS_SCREENSHOT, fullPage: true });
    fail = true; await clickButton('刷新'); await visible('统计服务暂时不可用，请稍后重试');
    assert.equal(await page.evaluate(() => document.body.innerText.includes('ANALYTICS_ENABLED=true')), false, 'storage outage never claims collection is disabled');
    assert.equal(await page.evaluate(() => document.body.innerText.includes('PV 12')), false, 'failed query does not leave stale totals');
    disabled = true; await clickButton('重试'); await visible('访问统计未启用'); await visible('ANALYTICS_ENABLED=true');
    disabled = false; fail = false; await clickButton('重试'); await visible('PV 12');
    isAdmin = false; const before = summaries.length;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => location.hash !== '#/analytics');
    assert.equal(summaries.length, before, 'non-admin never requests summary');
    guest = true;
    await page.goto(`${origin}/?anonymous=1#/analytics`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => location.hash === '#/account');
    assert.equal(summaries.length, before, 'anonymous visitor is redirected to account without requesting summary');
    // Serve the same local build under an intercepted HTTPS host to exercise production tracking without external traffic.
    await page.goto('https://analytics.example.test/#/guide', { waitUntil: 'domcontentloaded' });
    await visible('使用指南');
    await page.waitForFunction(() => location.hash === '#/guide');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(events.length, 1, 'initial public hash route tracks once');
    assert.equal(events[0].path, '/guide');
    await page.evaluate(() => { location.hash = '/guide?section=mcp&email=private'; });
    await visible('让你的 AI 直接查随心飞航班');
    assert.equal(events.length, 1, 'query-only hash navigation is not a page entry');
    await page.evaluate(() => { location.hash = '/account'; });
    await visible('登录随心飞');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(events.length, 2, 'public HashRouter navigation tracks a new page');
    assert.equal(events[1].path, '/account');
    assert.equal(events[0].visitorId, events[1].visitorId, 'navigation retains browser identity');
    assert.notEqual(events[0].eventId, events[1].eventId);
    await page.evaluate(() => { location.hash = '/Guide/'; });
    await page.waitForFunction(() => document.querySelector('h1')?.textContent === '使用指南');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(events.length, 3, 'valid case/trailing-slash aliases are tracked');
    assert.equal(events[2].path, '/guide');
    await page.evaluate(() => { location.hash = '/guide'; });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(events.length, 3, 'canonical-equivalent aliases do not duplicate PV');
    assert.equal(JSON.stringify(events).includes('private'), false, 'query data never enters event payload');
    console.log('PASS analytics UI: verified admin, totals/tables, errors/retry, non-admin/anonymous guard, desktop/mobile overflow, production HashRouter entries and query privacy');
  } finally {
    if (browser) await browser.close();
    await server.close();
    console.log('CLEANUP analytics UI: browser and preview server closed');
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
