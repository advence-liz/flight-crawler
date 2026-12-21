// Build first. Verifies share links preserve every planner/destination selection through real UI clicks.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const puppeteer = createRequire(resolve(__dirname, '../../backend/package.json'))('puppeteer');

const flight = {
  segments: [{
    origin: '上海', destination: '北京', flightNo: 'HU7601', cardType: '666权益卡航班',
    departureTime: '2026-12-05T01:00:00Z', arrivalTime: '2026-12-05T03:00:00Z', duration: 120,
  }],
  totalDuration: 120, transferCount: 0, layovers: [], score: 95,
};
const roundTrip = {
  outbound: flight,
  return: { ...flight, segments: [{ ...flight.segments[0], origin: '北京', destination: '上海', flightNo: 'HU7602' }] },
  totalDuration: 240, totalTransferCount: 0, score: 90, stayDuration: 3000, leaveDays: 0,
  departDate: '2026-12-05', returnDate: '2026-12-07', noLeaveNeeded: true, nights: 2,
  weekendScore: 90, patternLabel: '周末往返',
};

function hashQuery(url) {
  const hash = new URL(url).hash;
  return new URLSearchParams(hash.slice(hash.indexOf('?') + 1));
}

const encodedCity = city => `.${Buffer.from(city, 'utf8').toString('base64url')}`;

(async () => {
  const { preview } = await import('vite');
  const server = await preview({ root: resolve(__dirname, '..'), preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  let browser;
  try {
    browser = await puppeteer.launch({ headless: 'new', executablePath: process.env.PUPPETEER_EXECUTABLE_PATH });
    await browser.defaultBrowserContext().overridePermissions(origin, ['clipboard-read', 'clipboard-write']);

    const calls = [];
    const setupPage = async (page, record) => {
      page.setDefaultTimeout(5000);
      await page.setRequestInterception(true);
      page.on('request', request => {
        const url = new URL(request.url());
        if (!url.pathname.startsWith('/api/')) return void request.continue();
        const recordCall = body => record.push({ path: url.pathname, query: url.searchParams, body });
        const json = body => void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
        switch (url.pathname) {
          case '/api/flights/cities':
            return json({ origins: ['上海', '北京'], destinations: ['北京', '上海', '广州'], cityList: ['上海', '北京', '广州'],
              minDate: '2026-12-01', maxDate: '2026-12-31' });
          case '/api/flights/data-freshness':
            return json({ crawledAt: new Date().toISOString(), total: 300 });
          case '/api/flights/destinations':
            recordCall(null);
            return json({ totalCount: 1, dateRange: { start: '2026-12-03', end: '2026-12-09' }, destinations: [{
              destination: '广州', flightCount: 2, availableDates: ['2026-12-03'],
              cardTypes: ['666权益卡航班'], hasReturn: true, returnFlightCount: 1, returnAvailableDates: ['2026-12-09'],
            }] });
          case '/api/routes/round-trip': {
            const body = JSON.parse(request.postData());
            recordCall(body);
            return json({ routes: [roundTrip], searchParams: { ...body, autoDiscover: false } });
          }
          case '/api/routes/plan': {
            const body = JSON.parse(request.postData());
            recordCall(body);
            return json({ routes: [flight], searchParams: body });
          }
          case '/api/routes/explore': {
            const body = JSON.parse(request.postData());
            recordCall(body);
            return json({ destinations: [], total: 0, searchParams: body });
          }
          case '/api/routes/date-window':
            return json({ outbound: { dates: ['2026-12-01', '2026-12-02'], first: '2026-12-01', last: '2026-12-02' },
              return: { dates: ['2026-12-05', '2026-12-07'], first: '2026-12-05', last: '2026-12-07' }, hasReturn: true });
          case '/api/routes/discover-transfer':
            return json({ roundTrip: [], oneWay: [], total: 0 });
          case '/api/routes/travel-windows':
            return json({ windows: [] });
          default:
            return json({});
        }
      });
    };

    const clickButton = async (page, text) => {
      const handle = await page.waitForFunction(label => [...document.querySelectorAll('button')]
        .find(button => button.offsetParent !== null && button.textContent.includes(label)), {}, text);
      const element = handle.asElement();
      assert.ok(element, `visible button "${text}" must exist`);
      await element.click();
    };

    const waitForText = (page, text) => page.waitForFunction(t => document.body.innerText.replace(/\s+/g, '').includes(t), {}, text.replace(/\s+/g, ''));

    const readShareModalUrl = async page => {
      await page.waitForSelector('.ant-modal input[aria-label="分享链接"], .ant-modal textarea[aria-label="分享链接"]');
      return page.$eval('.ant-modal input[aria-label="分享链接"], .ant-modal textarea[aria-label="分享链接"]', el => el.value);
    };

    // 1. Route planner: share and reopen a full origin/destination/dates/filter link.
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await setupPage(page, calls);
    const plannerParams = new URLSearchParams({
      tab: 'plan', origin: '上海', destination: '北京',
      departureDate: '2026-12-01', departureDateEnd: '2026-12-02',
      returnDate: '2026-12-05', returnDateEnd: '2026-12-07',
      maxTransfers: '0', flightType: '666权益卡航班', sortBy: 'stay', maxStayDays: '7',
    });
    await page.goto(`${origin}/#/route-planner?${plannerParams.toString()}`);
    await waitForText(page, '共 1 个方案');
    const plannerBodies = () => calls.filter(c => c.path === '/api/routes/round-trip').map(c => c.body);
    assert.deepEqual(plannerBodies()[0], {
      origin: '上海', destination: '北京', departureDate: '2026-12-01', departureDateEnd: '2026-12-02',
      returnDate: '2026-12-05', returnDateEnd: '2026-12-07', minLayoverHours: 2, maxLayoverHours: 24,
      maxTransfers: 0, flightType: '666权益卡航班', sortBy: 'stay', maxStayDays: 7,
    }, 'opening a full planner link must restore every selection');

    await clickButton(page, '分享');
    const routeShareUrl = await readShareModalUrl(page);
    assert.ok(routeShareUrl.startsWith(`${origin}/#/route-planner?`), `share link must stay on route planner: ${routeShareUrl}`);
    const legacyRouteShareUrl = `${origin}/#/route-planner?${plannerParams.toString()}`;
    assert.ok(routeShareUrl.length < legacyRouteShareUrl.length * 0.7, `compact share link must be much shorter: ${routeShareUrl.length} vs ${legacyRouteShareUrl.length}`);
    assert.ok(!routeShareUrl.includes('%E'), `compact share link must not percent-encode CJK city names: ${routeShareUrl}`);
    const shared = hashQuery(routeShareUrl);
    assert.deepEqual(Object.fromEntries(shared), {
      t: 'plan', o: encodedCity('上海'), d: encodedCity('北京'),
      a: '261201', b: '261202', c: '261205', e: '261207',
      x: '0', f: '666', s: 'stay', m: '7',
    }, 'share link must include origin, destination, dates and all planner options in compact form');

    await clickButton(page, '复制链接');
    await waitForText(page, '已复制');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), routeShareUrl, 'copy button must write the exact share link');
    await page.click('.ant-modal-close');
    await page.waitForFunction(() => !document.querySelector('.ant-modal-wrap') || getComputedStyle(document.querySelector('.ant-modal-wrap')).display === 'none');

    // Changing the visible sort option must update both the address bar and the next share link.
    const sortTrigger = await page.waitForFunction(() => [...document.querySelectorAll('.ant-select')]
      .find(select => select.offsetParent !== null && select.textContent.includes('停留最久')));
    await sortTrigger.asElement().click();
    const durationOption = await page.waitForFunction(() => [...document.querySelectorAll('.ant-select-item-option')]
      .find(option => option.offsetParent !== null && option.textContent.includes('总耗时最短')));
    await durationOption.asElement().evaluate(option => option.click());
    await page.waitForFunction(() => {
      const hash = new URL(location.href).hash;
      return hash.includes('s=duration') && hash.includes('m=7');
    });
    const synced = hashQuery(page.url());
    assert.equal(synced.get('o'), encodedCity('上海'));
    assert.equal(synced.get('d'), encodedCity('北京'));
    assert.equal(synced.get('a'), '261201');
    assert.equal(synced.get('b'), '261202');
    assert.equal(synced.get('c'), '261205');
    assert.equal(synced.get('e'), '261207');
    assert.equal(synced.get('x'), '0');
    assert.equal(synced.get('f'), '666');
    assert.equal(synced.get('s'), 'duration');
    assert.equal(synced.get('m'), '7');
    assert.ok(!page.url().includes('origin='), 'address bar must keep compact params after search');
    await page.waitForFunction(() => document.querySelectorAll('.ant-btn').length > 0);
    await clickButton(page, '分享');
    const updatedShare = hashQuery(await readShareModalUrl(page));
    assert.equal(updatedShare.get('s'), 'duration', 'share link must reflect the changed sort option');

    // Recipient opening the original link gets the same restored query.
    const recipient = await browser.newPage();
    const recipientCalls = [];
    await setupPage(recipient, recipientCalls);
    await recipient.setViewport({ width: 1280, height: 900 });
    await recipient.goto(routeShareUrl);
    await waitForText(recipient, '共 1 个方案');
    const received = recipientCalls.filter(c => c.path === '/api/routes/round-trip').map(c => c.body)[0];
    assert.equal(received.origin, '上海');
    assert.equal(received.destination, '北京');
    assert.equal(received.sortBy, 'stay');
    assert.equal(received.maxStayDays, 7);
    assert.equal(received.flightType, '666权益卡航班');
    await recipient.close();

    // 2. Destination query: origin/date range/card type also survive a shared link.
    const destinationPage = await browser.newPage();
    const destinationCalls = [];
    await setupPage(destinationPage, destinationCalls);
    await destinationPage.setViewport({ width: 1280, height: 900 });
    const destinationParams = new URLSearchParams({
      origin: '北京', departureDate: '2026-12-03', departureDateEnd: '2026-12-09', flightType: '666权益卡航班',
    });
    await destinationPage.goto(`${origin}/#/destination?${destinationParams.toString()}`);
    await waitForText(destinationPage, '广州');
    const firstQuery = destinationCalls.find(c => c.path === '/api/flights/destinations');
    assert.deepEqual(Object.fromEntries(firstQuery.query), {
      origin: '北京', startDate: '2026-12-03', endDate: '2026-12-09', flightType: '666权益卡航班', includeReturn: 'true',
    });
    assert.equal(await destinationPage.evaluate(() => [...document.querySelectorAll('button')]
      .filter(button => button.offsetParent !== null && button.textContent.includes('分享')).length), 1,
    'destination query must expose exactly one share button');
    await clickButton(destinationPage, '分享');
    const destinationShare = await readShareModalUrl(destinationPage);
    assert.ok(destinationShare.startsWith(`${origin}/#/destination?`), `destination share must stay on destination page: ${destinationShare}`);
    assert.ok(!destinationShare.includes('%E'), `destination share must use compact city encoding: ${destinationShare}`);
    assert.deepEqual(Object.fromEntries(hashQuery(destinationShare)), {
      o: encodedCity('北京'), a: '261203', b: '261209', f: '666',
    });
    const destinationRecipient = await browser.newPage();
    const destinationRecipientCalls = [];
    await setupPage(destinationRecipient, destinationRecipientCalls);
    await destinationRecipient.setViewport({ width: 1280, height: 900 });
    await destinationRecipient.goto(destinationShare);
    await waitForText(destinationRecipient, '广州');
    assert.deepEqual(Object.fromEntries(destinationRecipientCalls.find(c => c.path === '/api/flights/destinations').query), {
      origin: '北京', startDate: '2026-12-03', endDate: '2026-12-09', flightType: '666权益卡航班', includeReturn: 'true',
    }, 'opening a compact destination link must restore every query field');
    await destinationRecipient.close();
    // Error path: when clipboard access is blocked, keep the link selectable and explain the fallback.
    await destinationPage.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error('clipboard blocked')) },
      });
      document.execCommand = () => false;
    });
    await clickButton(destinationPage, '复制链接');
    await waitForText(destinationPage, '无法自动复制');
    assert.ok(await destinationPage.evaluate(() => [...document.querySelectorAll('.ant-modal button')]
      .some(button => button.textContent.replace(/\s+/g, '') === '复制链接')), 'copy failure must leave the copy button available');
    await destinationPage.close();

    // 3. Flight map: share preserves origin/date range/card type and the active map filter.
    const mapPage = await browser.newPage();
    const mapCalls = [];
    await setupPage(mapPage, mapCalls);
    await mapPage.setViewport({ width: 1280, height: 900 });
    const mapParams = new URLSearchParams({
      origin: '北京', departureDate: '2026-12-03', departureDateEnd: '2026-12-09',
      flightType: '666权益卡航班', viewMode: 'return',
    });
    await mapPage.goto(`${origin}/#/flight-map?${mapParams.toString()}`);
    await waitForText(mapPage, '航线关系图');
    const mapQuery = mapCalls.find(c => c.path === '/api/flights/destinations');
    assert.deepEqual(Object.fromEntries(mapQuery.query), {
      origin: '北京', startDate: '2026-12-03', endDate: '2026-12-09', flightType: '666权益卡航班',
    });
    assert.equal(await mapPage.evaluate(() => [...document.querySelectorAll('button')]
      .filter(button => button.offsetParent !== null && button.textContent.includes('分享')).length), 1,
    'flight map must expose exactly one share button');
    await clickButton(mapPage, '分享');
    const mapShare = await readShareModalUrl(mapPage);
    assert.ok(mapShare.startsWith(`${origin}/#/flight-map?`), `map share must stay on flight map: ${mapShare}`);
    assert.ok(!mapShare.includes('%E'), `map share must use compact city encoding: ${mapShare}`);
    assert.deepEqual(Object.fromEntries(hashQuery(mapShare)), {
      o: encodedCity('北京'), a: '261203', b: '261209', f: '666', v: 'return',
    });
    const mapRecipient = await browser.newPage();
    const mapRecipientCalls = [];
    await setupPage(mapRecipient, mapRecipientCalls);
    await mapRecipient.setViewport({ width: 1280, height: 900 });
    await mapRecipient.goto(mapShare);
    await waitForText(mapRecipient, '航线关系图');
    assert.deepEqual(Object.fromEntries(mapRecipientCalls.find(c => c.path === '/api/flights/destinations').query), {
      origin: '北京', startDate: '2026-12-03', endDate: '2026-12-09', flightType: '666权益卡航班',
    }, 'opening a compact map link must restore origin, dates and card type');
    await mapRecipient.close();
    await mapPage.close();

    // 4. Mobile planner keeps sharing reachable after the search form collapses.
    const mobile = await browser.newPage();
    await setupPage(mobile, []);
    await mobile.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await mobile.goto(`${origin}/#/route-planner?${plannerParams.toString()}`);
    await waitForText(mobile, '共 1 个方案');
    await waitForText(mobile, '修改');
    await clickButton(mobile, '分享');
    const mobileShare = await readShareModalUrl(mobile);
    assert.equal(hashQuery(mobileShare).get('d'), encodedCity('北京'));
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile share controls must not overflow');
    await mobile.close();

    console.log('PASS: compact share links restore selections, legacy long links still work, dedupe buttons, copy, and work on mobile');
  } finally {
    await browser?.close();
    const closed = once(server.httpServer, 'close');
    server.httpServer.close();
    await closed;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
