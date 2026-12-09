// Build both apps first. Use a local provider fixture and in-memory SQLite; never use real credentials.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const backend = createRequire(resolve(__dirname, '../../backend/package.json'));
const puppeteer = backend('puppeteer');

(async () => {
  const { preview } = await import('vite');
  const { NestFactory } = backend('@nestjs/core');
  const { UnauthorizedException } = backend('@nestjs/common');
  const { DataSource } = backend('typeorm');
  const day = offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const beijingDay = offset => new Date(Date.now() + 8 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
  const daysToNextSaturday = 12 - (new Date(beijingDay(0)).getUTCDay() + 6) % 7;
  const nextWeekend = { startDate: beijingDay(daysToNextSaturday), endDate: beijingDay(daysToNextSaturday + 1) };
  const criteria = {
    origin: '上海浦东', destination: '长沙', startDate: day(3), endDate: day(5), card: '666', maxTransfers: 0,
    maxLeaveDays: null, minStayHours: null, maxStayHours: null, departureWeekday: null, arrivalWeekday: null,
    departAfter: null, arriveBefore: null, unresolved: [],
  };
  const labCriteria = { ...criteria, destination: null,
    startDate: new Date(Date.now() + 8 * 3600000 + 86400000).toISOString().slice(0, 10),
    endDate: new Date(Date.now() + 8 * 3600000 + 8 * 86400000).toISOString().slice(0, 10),
    returnDepartAfter: null };
  const requests = [];
  const provider = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      requests.push(input);
      assert.equal(req.url, '/chat/completions');
      assert.equal(input.tools[0].function.name, 'search_round_trips');
      assert.equal(input.tools[1].function.name, 'update_trip_requirements');
      assert.equal(input.max_tokens, 4096);
      assert.deepEqual(input.thinking, { type: 'disabled' });
      const latest = input.messages.at(-1).content;
      const args = latest === '666卡，明后天想找个地方直飞来回' ? { ...criteria, origin: null }
        : latest === '上海浦东出发，帮我找不下雨、酒店不超过500的地方' ? { ...criteria, startDate: null, endDate: null, unverifiedConstraints: ['不下雨', '酒店不超过500'] }
        : latest === '不要求天气和酒店预算了，先别重查' ? { text: '已取消天气和酒店预算要求，不重新查航班。', unverifiedConstraints: [] }
        : latest === '上海浦东到长沙，666卡，有哪些直飞往返？' ? { ...criteria, startDate: null, endDate: null }
        : latest === '改成下周末，其他照旧' ? { ...criteria, ...nextWeekend }
        : requests.length === 1 ? criteria : requests.length === 2 ? { ...criteria, returnDepartAfter: '14:00' }
        : requests.length === 3 ? labCriteria : { ...labCriteria, returnDepartAfter: '14:00' };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'fixture', model: 'deepseek-flash', usage: { prompt_tokens: 41, completion_tokens: 13, total_tokens: 54 }, choices: [{ index: 0, finish_reason: 'tool_calls',
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'flight-search', type: 'function',
          function: { name: latest === '不要求天气和酒店预算了，先别重查' ? 'update_trip_requirements' : 'search_round_trips', arguments: JSON.stringify(args) } }] } }] }));
    } catch (err) {
      res.writeHead(400).end(String(err));
    }
  }).listen(0, '127.0.0.1');
  let app, web, browser;
  try {
    await once(provider, 'listening');
    Object.assign(process.env, { NODE_ENV: 'test', DB_DATABASE: ':memory:', CRAWLER_ENABLED: 'false',
      SITE_AUTH_ENABLED: 'true', TRIP_AI_ENABLED: 'true', DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_MODEL: 'deepseek-flash',
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${provider.address().port}`, RENDER: '' });
    const { AppModule } = backend('./dist/app.module');
    const { SiteAuthService } = backend('./dist/modules/route/site-auth.service');
    const { DeepSeekTripModel } = backend('./dist/modules/route/deepseek-trip-model');
    const { FlightMcpQuota } = backend('./dist/modules/route/flight-mcp-quota');
    const { Flight } = backend('./dist/modules/flight/entities/flight.entity');
    app = await NestFactory.create(AppModule, { logger: false });
    app.setGlobalPrefix('api');
    process.env.FLIGHT_MCP_QUOTA_DATABASE_URL = 'fixture';
    const store = app.get(FlightMcpQuota);
    let saved;
    store.readTripSettings = async () => saved;
    store.saveTripSettings = async (patch, defaults) => (saved = { ...(saved ?? defaults), ...patch });
    let budgetLimit = 5_000_000_000;
    const model = app.get(DeepSeekTripModel);
    model.usage = async () => ({ date: day(0), limitNanoCny: budgetLimit, accountedNanoCny: 42_000_000, estimatedNanoCny: 20_000_000 });
    model.setDailyLimit = async value => { budgetLimit = value; };
    let reservedLimit;
    store.reserveChat = async (_id, limit) => { reservedLimit = limit; return false; };
    app.get(SiteAuthService).user = async req => {
      const cookie = req.headers.cookie;
      if (cookie !== 'trip-smoke=admin' && cookie !== 'trip-smoke=member') throw new UnauthorizedException();
      return { id: 'fixture', name: 'Fixture', email: 'fixture@example.test', hasToken: false, isAdmin: cookie === 'trip-smoke=admin' };
    };
    await app.listen(0, '127.0.0.1');
    const flights = app.get(DataSource).getRepository(Flight);
    await flights.insert([
      { flightNo: 'HU1001', origin: '上海浦东', destination: '长沙', date: day(3) },
      { flightNo: 'HU1002', origin: '长沙', destination: '上海浦东', date: day(5) },
    ].map(({ date, ...flight }) => ({ ...flight, departureTime: new Date(`${date}T15:00:00Z`),
      arrivalTime: new Date(`${date}T17:00:00Z`), crawledAt: new Date(), cardType: '666权益卡航班', has666Card: true })));
    web = await preview({ root: resolve(__dirname, '..'), preview: { host: '127.0.0.1', port: 0,
      proxy: { '/api': { target: await app.getUrl() } } } });
    const origin = `http://127.0.0.1:${web.httpServer.address().port}`;
    assert.equal((await fetch(`${origin}/api/routes/ai-trip/chat`, { method: 'POST' })).status, 401);
    browser = await puppeteer.launch({ headless: 'new', executablePath: process.env.PUPPETEER_EXECUTABLE_PATH });
    const page = await browser.newPage();
    page.setDefaultTimeout(12_000);
    await page.setCookie({ name: 'trip-smoke', value: 'admin', url: origin });
    await page.goto(`${origin}/#/guide`, { waitUntil: 'domcontentloaded' });
    const clickButton = text => page.waitForFunction(label => {
      const button = [...document.querySelectorAll('button')].find(el => el.offsetWidth && !el.disabled &&
        el.textContent.trim().replace(/\s/g, '') === label.replace(/\s/g, ''));
      if (!button) return false;
      button.click();
      return true;
    }, {}, text);
    const visible = text => page.waitForFunction(label => document.body.innerText.includes(label), {}, text);
    const send = async text => {
      const selector = 'textarea[placeholder="说说你想怎么飞"]';
      await page.waitForSelector(`${selector}:not([disabled])`);
      await page.type(selector, text);
      await page.keyboard.press('Enter');
    };
    await clickButton('行程助手');
    await visible('观测开启时，脱敏后的对话与查询条件会发送至 Langfuse Japan');
    await visible('自动脱敏可能遗漏，请勿填写敏感信息');
    await page.setViewport({ width: 390, height: 844 });
    await page.waitForFunction(() => {
      const notice = document.querySelector('textarea[placeholder="说说你想怎么飞"]')?.closest('[class*="composer"]')?.querySelector('small');
      if (!notice) return false;
      const rect = notice.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth;
    });
    await page.setViewport({ width: 1280, height: 800 });
    await send(`上海浦东到长沙，${day(3)} 到 ${day(5)}，666卡`);
    await visible('找到 1 个符合条件的方案：长沙');
    await page.click('[role=log] details summary');
    await visible('HU1001');
    await visible('HU1002');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await clickButton('行程助手');
    await visible('找到 1 个符合条件的方案：长沙');
    await page.click('[role=log] details summary');
    await visible('HU1002');
    assert.equal(requests.length, 1, 'restore must not call the model');
    await send('返程14点以后');
    await page.waitForFunction(() => document.querySelectorAll('[role=log] details summary').length >= 4);
    await page.evaluate(() => document.querySelectorAll('[role=log] details summary')[3].click());
    await visible('返程 14:00 后起飞');
    assert.equal(requests.length, 2);
    assert.match(requests[1].messages[0].content, /上一轮已执行条件.*"card":"666"/);
    assert.equal(requests[1].messages.at(-1).content, '返程14点以后');
    await clickButton('新对话');
    await page.waitForFunction(() => !document.querySelector('[role=log] details'));
    for (const path of ['/api/routes/trip-lab/graph', '/api/routes/ai-trip/lab-chat']) {
      const labUrl = origin + path;
      assert.equal((await fetch(labUrl, { method: 'POST' })).status, 401);
    }
    const exhausted = await fetch(`${origin}/api/routes/ai-trip/lab-chat`, { method: 'POST', headers: { cookie: 'trip-smoke=member' } });
    assert.equal(exhausted.status, 429);
    assert.equal(reservedLimit, 10);
    assert.equal(requests.length, 2, 'exhausted member must not reach the model');
    const memberContext = await browser.createBrowserContext();
    try {
      const memberPage = await memberContext.newPage();
      await memberPage.setCookie({ name: 'trip-smoke', value: 'member', url: origin });
      await memberPage.goto(`${origin}/#/trip-lab`, { waitUntil: 'domcontentloaded' });
      await memberPage.waitForSelector('main h2', { timeout: 4000 });
      await memberPage.waitForFunction(() => [...document.querySelectorAll('header [role="menuitem"]')]
        .some(item => item.textContent.includes('行程对照实验')), { timeout: 4000 });
      assert.equal(await memberPage.$eval('main h2', heading => heading.textContent), '行程对照实验');
      const rules = await memberPage.evaluate(async input => {
        const response = await fetch('/api/routes/trip-lab/graph', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
        return { status: response.status, outcome: (await response.json()).outcome };
      }, { origin: labCriteria.origin, startDate: labCriteria.startDate, endDate: labCriteria.endDate, card: '666', maxTransfers: 0 });
      assert.deepEqual(rules, { status: 200, outcome: 'matches' });
    } finally { await memberContext.close(); }
    const guestContext = await browser.createBrowserContext();
    try {
      const guestPage = await guestContext.newPage();
      await guestPage.goto(`${origin}/#/trip-lab`, { waitUntil: 'domcontentloaded' });
      await guestPage.waitForFunction(() => location.hash === '#/account');
      assert.equal(await guestPage.evaluate(() => [...document.querySelectorAll('header [role=menuitem]')]
        .some(item => item.textContent.includes('行程对照实验'))), false);
    } finally { await guestContext.close(); }
    await page.goto(`${origin}/#/trip-lab`, { waitUntil: 'domcontentloaded' });
    await clickButton('只跑 LangGraph');
    await visible('规则排序');
    await visible('HU1002');
    assert.equal(requests.length, 2, 'rules-only comparison must not call the model');
    let graphRuns = 0;
    let failOnce = true;
    await page.setRequestInterception(true);
    const inject = async req => {
      const path = new URL(req.url()).pathname;
      if (path === '/api/routes/trip-lab/graph') graphRuns++;
      if (path === '/api/routes/ai-trip/lab-chat' && failOnce) {
        failOnce = false;
        await req.respond({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: '模型暂不可用' }) });
      } else await req.continue();
    };
    page.on('request', inject);
    await clickButton('运行对照（会调用模型）');
    await visible('模型暂不可用');
    await visible('共享搜索返回 1 个候选');
    await visible('HU1002');
    const changedOrigin = 'input#origin';
    await page.focus(changedOrigin);
    await page.$eval(changedOrigin, input => input.select());
    await page.type(changedOrigin, '北京');
    await clickButton('只重试 AI（原条件）');
    await visible('条件与快照一致 · 共同目的地 1 个 · 目的地及顺序相同');
    assert.equal(graphRuns, 1, 'AI retry must not rerun the graph');
    assert.equal(requests.length, 3, 'one AI comparison calls the model once');
    assert.match(requests[2].messages.at(-1).content, /上海浦东.*整趟旅行范围.*666权益卡/);
    assert.doesNotMatch(requests[2].messages.at(-1).content, /北京出发/);
    await visible('返程（北京时间）');
    await visible(`${day(5)} 15:00`);
    await visible('模型阶段');
    const timings = await page.evaluate(() => document.body.innerText.match(/请求往返 \d+ ms/g));
    assert.equal(timings?.length, 2);
    await page.setRequestInterception(false);
    page.off('request', inject);
    console.log(`PASS trip lab: same conditions/snapshot, flight times, isolated AI retry; ${timings.join(' / ')} (model fixture)`);
    await page.focus(changedOrigin);
    await page.$eval(changedOrigin, input => input.select());
    await page.type(changedOrigin, '上海浦东');
    await clickButton('运行对照（会调用模型）');
    await visible('条件不一致：返程起飞下限');
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('tr')].some(row =>
      row.innerText.includes('返程起飞下限') && row.innerText.includes('14:00'))), true);
    await page.setViewport({ width: 390, height: 844 });
    await page.waitForFunction(() => document.querySelector('header button[aria-label="打开导航菜单"]'));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(`${origin}/#/guide`, { waitUntil: 'domcontentloaded' });
    await clickButton('行程助手');
    await send('666卡，明后天想找个地方直飞来回');
    await visible('你想从哪座城市或哪个机场出发？');
    const nextTurn = () => page.waitForResponse(response => new URL(response.url()).pathname === '/api/routes/ai-trip/conversation' &&
      response.request().method() === 'POST' && response.ok()).then(response => response.json());
    const candidateTurn = nextTurn();
    await send('上海浦东出发，帮我找不下雨、酒店不超过500的地方');
    const { reply: candidateReply } = await candidateTurn;
    await visible('仅按航班条件筛出的航班候选：长沙');
    await visible('尚未核验：不下雨、酒店不超过500');
    assert.deepEqual(candidateReply.unverifiedConstraints, ['不下雨', '酒店不超过500']);
    assert.equal(candidateReply.criteria.unresolved.length, 0);
    assert.equal('unverifiedConstraints' in candidateReply.criteria, false);
    assert.doesNotMatch(candidateReply.text, /要先这样查吗|符合全部条件|符合条件的方案/);
    const warningBeforeCards = () => page.evaluate(() => {
      const turns = [...document.querySelectorAll('[role=log] [class*=turn]')];
      const turn = turns.findLast(el => el.querySelector('details'));
      const warning = turn?.querySelector('.ant-alert-warning');
      const card = turn?.querySelector('details');
      return !!warning && !!card && !!(warning.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    assert.equal(await warningBeforeCards(), true, 'unchecked requirements must be visible before flight cards');
    assert.equal(requests.length, 6, 'one missing-origin question and one candidate search use two model requests');
    const firstTurn = nextTurn();
    await send('上海浦东到长沙，666卡，有哪些直飞往返？');
    const { reply: defaultReply } = await firstTurn;
    await visible('你没限定日期，我先按');
    await visible('仅按航班条件筛出的航班候选：长沙');
    assert.deepEqual(defaultReply.unverifiedConstraints, candidateReply.unverifiedConstraints);
    assert.equal(requests.length, 7, 'one model request should be enough to apply dates and search');
    assert.equal(defaultReply.criteria.startDate, beijingDay(0));
    assert.equal(defaultReply.criteria.endDate, beijingDay(13));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await clickButton('行程助手');
    await visible('你没限定日期，我先按');
    assert.equal(await warningBeforeCards(), true, 'reload must restore the warning with the flight cards');
    assert.equal(requests.length, 7, 'reload restores the conversation without another model call');
    const secondTurn = nextTurn();
    await send('改成下周末，其他照旧');
    const { reply: changedReply } = await secondTurn;
    assert.deepEqual(changedReply.criteria, { ...defaultReply.criteria, ...nextWeekend });
    assert.deepEqual(changedReply.unverifiedConstraints, candidateReply.unverifiedConstraints);
    assert.equal(requests.length, 8, 'the date-only follow-up makes one model call');
    assert.ok(requests[7].messages[0].content.includes(JSON.stringify(defaultReply.criteria)), 'the model receives the actual executed defaults');
    assert.match(requests[7].messages[0].content, /上一轮尚未核验的附加要求.*不下雨/);
    await page.setViewport({ width: 390, height: 844 });
    await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
    const clearTurn = nextTurn();
    await send('不要求天气和酒店预算了，先别重查');
    const { reply: clearedReply } = await clearTurn;
    assert.deepEqual(clearedReply.unverifiedConstraints, []);
    assert.equal('results' in clearedReply, false, 'cancelling alone must not search');
    assert.equal('criteria' in clearedReply, false, 'cancelling alone must not replace executed flight criteria');
    assert.doesNotMatch(clearedReply.text, /尚未核验/);
    await page.waitForFunction(text => {
      const turns = [...document.querySelectorAll('[role=log] [class*=turn]')];
      const latest = turns.at(-1);
      return latest?.innerText.includes(text) && !latest.querySelector('.ant-alert-warning');
    }, {}, clearedReply.text);
    assert.equal(requests.length, 9, 'clearing external requirements does not add another model call');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await clickButton('行程助手');
    await visible(clearedReply.text);
    const afterClearTurn = nextTurn();
    await send('上海浦东到长沙，666卡，有哪些直飞往返？');
    const { reply: afterClearReply } = await afterClearTurn;
    assert.deepEqual(afterClearReply.unverifiedConstraints, []);
    assert.doesNotMatch(afterClearReply.text, /尚未核验/);
    await visible('找到 1 个符合条件的方案：长沙');
    assert.equal(requests.length, 10, 'restoring cleared requirements must not call the model');
    await page.setViewport({ width: 1280, height: 800 });
    console.log('PASS assistant: candidates before clarification, unchecked warning before cards/restored/follow-up, explicit removal, mobile layout (model fixture)');
    const requestsBeforeSettings = requests.length;
    const settingsUrl = `${origin}/api/admin/ai-settings`;
    assert.equal((await fetch(settingsUrl)).status, 401);
    for (const method of ['GET', 'PATCH']) {
      assert.equal((await fetch(settingsUrl, { method, headers: { cookie: 'trip-smoke=member' } })).status, 403);
    }
    await page.goto(`${origin}/#/ai-settings`, { waitUntil: 'domcontentloaded' });
    await visible('当前 10 次／人');
    await visible('脱敏后的对话输入、助手回复和查询条件');
    await visible('不采集 Cookie 或账号身份');
    await visible('规则脱敏可能遗漏');
    await visible('Langfuse 的访问权限与数据保留期限需单独配置');
    assert.equal(await page.evaluate(() => document.body.innerText.includes('不上传对话原文、查询条件或用户身份')), false);
    const usageUrl = `${origin}/api/routes/ai-trip/usage`;
    const budgetPatch = (cookie, dailyLimitCny) => fetch(usageUrl, { method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ dailyLimitCny }) });
    assert.equal((await budgetPatch('trip-smoke=member', '0')).status, 403);
    assert.equal((await budgetPatch('trip-smoke=admin', '0.001')).status, 400);
    assert.equal(budgetLimit, 5_000_000_000);
    const budget = 'input[aria-label="全站每日金额上限"]';
    await page.waitForSelector(budget);
    await page.focus(budget);
    await page.$eval(budget, input => input.select());
    await page.keyboard.press('Backspace');
    await page.type(budget, '3.25');
    await clickButton('保存预算');
    await visible('上限 ¥3.25');
    assert.equal(budgetLimit, 3_250_000_000);
    const quota = 'input[aria-label="普通账号每日对话上限"]';
    await page.focus(quota);
    await page.$eval(quota, input => input.select());
    await page.keyboard.press('Backspace');
    await page.type(quota, '7');
    await page.waitForFunction(selector => document.querySelector(selector)?.value === '7', {}, quota);
    await clickButton('保存额度');
    await visible('当前 7 次／人');
    const member = await fetch(`${origin}/api/routes/ai-trip/chat`, { method: 'POST', headers: { cookie: 'trip-smoke=member' } });
    assert.equal(member.status, 429);
    assert.equal(reservedLimit, 7);
    await page.waitForFunction(() => {
      const toggle = document.querySelector('[role=switch][aria-label="网站行程助手"]');
      if (!toggle || toggle.disabled) return false;
      toggle.click();
      return true;
    });
    await page.waitForSelector('[role=switch][aria-label="网站行程助手"][aria-checked=false]');
    const paused = await fetch(`${origin}/api/routes/ai-trip/chat`, { method: 'POST', headers: { cookie: 'trip-smoke=admin' } });
    assert.equal(paused.status, 503);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[role=switch][aria-label="网站行程助手"][aria-checked=false]');
    await visible('当前 7 次／人');
    await visible('上限 ¥3.25');
    await visible('已计入 ¥0.0420');
    assert.equal(requests.length, requestsBeforeSettings, 'admin settings and inspection do not call the model');
    console.log('PASS admin-only settings → change quota and pause immediately → reload');
    console.log('PASS browser useChat → NestJS → LangChain tool call → SQLite → flight cards and follow-up');
  } finally {
    await browser?.close();
    await web?.close();
    await app?.close();
    provider.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
