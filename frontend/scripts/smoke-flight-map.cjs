// Build first. Exercise real canvas label taps without a live backend.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const puppeteer = createRequire(resolve(__dirname, '../../backend/package.json'))('puppeteer');

(async () => {
  const { preview } = await import('vite');
  const server = await preview({ root: resolve(__dirname, '..'), preview: { host: '127.0.0.1', port: 0 } });
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  let browser;
  try {
    browser = await puppeteer.launch({ headless: 'new', executablePath: process.env.PUPPETEER_EXECUTABLE_PATH });
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.setRequestInterception(true);
    page.on('request', request => {
      const url = new URL(request.url());
      if (!url.pathname.startsWith('/api/')) return void request.continue();
      const json = body => void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
      switch (url.pathname) {
        case '/api/flights/cities': return json({ origins: ['上海'], destinations: ['北京', '广州'], cityList: ['上海', '北京', '广州'] });
        case '/api/flights/destinations': return json({ totalCount: 2, destinations: [
          { destination: '北京', flightCount: 1, availableDates: ['2026-12-15'], hasReturn: true, returnFlightCount: 1, returnAvailableDates: ['2026-12-16'], cardTypes: [] },
          { destination: '广州', flightCount: 1, availableDates: ['2026-12-15'], hasReturn: false, cardTypes: [] },
        ] });
        case '/api/routes/discover-transfer': return json({ roundTrip: [{ city: '成都', outboundCount: 1, returnCount: 1,
          outboundRoutes: [{ segments: [{ destination: '北京' }, { destination: '成都' }] }] }], oneWay: [{ city: '昆明', routeCount: 1,
          routes: [{ segments: [{ destination: '广州' }, { destination: '昆明' }] }] }] });
        case '/api/routes/ai-trip/status': return json({ chatEnabled: false });
        default: return json({ routes: [], outbound: { dates: [] }, return: { dates: [] }, hasReturn: false });
      }
    });
    // Locate the rendered label through the React chart instance; interaction itself is a real tap/click.
    const locateLabel = async city => {
      await page.waitForFunction(() => {
        const container = document.querySelector('.echarts-for-react');
        if (!container) return false;
        let fiber = container[Object.keys(container).find(key => key.startsWith('__reactFiber$'))];
        while (fiber && typeof fiber.stateNode?.getEchartsInstance !== 'function') fiber = fiber.return;
        const component = fiber?.stateNode;
        const chart = component?.getEchartsInstance();
        return chart?.getModel()?.getSeriesByIndex(0)?.getData().count() === 5
          && chart._$handlers?.click?.some(handler => handler.h === component.eventHandlerRefs.click);
      });
      return page.evaluate(async name => {
        const container = document.querySelector('.echarts-for-react');
        let fiber = container[Object.keys(container).find(key => key.startsWith('__reactFiber$'))];
        while (fiber && typeof fiber.stateNode?.getEchartsInstance !== 'function') fiber = fiber.return;
        const chart = fiber.stateNode.getEchartsInstance();
        chart.setOption({ series: [{ force: { layoutAnimation: false } }] });
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        const data = chart.getModel().getSeriesByIndex(0).getData();
        const index = Array.from({ length: data.count() }, (_, i) => i).find(i => data.getName(i) === name);
        const element = data.getItemGraphicEl(index);
        let label = element.getTextContent();
        element.traverse(child => { label ||= child.getTextContent(); });
        if (!label) throw new Error(`No rendered label for ${name}`);
        const rect = label.getBoundingRect();
        const point = label.transformCoordToGlobal(rect.x + rect.width / 2, rect.y + rect.height / 2);
        const bounds = container.getBoundingClientRect();
        return { x: bounds.left + point[0], y: bounds.top + point[1], hit: chart.getZr().handler.findHover(point[0], point[1]).target?.type };
      }, city);
    };
    for (const mobile of [true, false]) {
      await page.setViewport({ width: mobile ? 390 : 1280, height: mobile ? 844 : 900, isMobile: mobile, hasTouch: mobile });
      for (const [city, roundTrip] of [['北京', true], ['广州', false], ['成都', true], ['昆明', false]]) {
        await page.goto(`${base}/?case=${mobile}-${city}#/flight-map?origin=上海&departureDate=2026-12-15&returnDate=2026-12-20`);
        await page.waitForFunction(() => document.body.innerText.includes('航线关系图') && document.body.innerText.includes('2'));
        await page.waitForFunction(() => !document.body.innerText.includes('搜索中'));
        await page.$eval('.echarts-for-react', element => element.scrollIntoView({ block: 'center' }));
        const point = await locateLabel(city);
        assert.ok(point.x > 0 && point.x < (mobile ? 390 : 1280) && point.y > 0 && point.y < (mobile ? 844 : 900), `label ${city} must be on screen`);
        if (mobile) await page.touchscreen.tap(point.x, point.y);
        else await page.mouse.click(point.x, point.y);
        try {
          await page.waitForFunction(() => location.hash.startsWith('#/route-planner?'), { timeout: 3000 });
        } catch (error) {
          console.error('Navigation failed:', await page.evaluate(() => ({ hash: location.hash })));
          throw error;
        }
        const hash = await page.evaluate(() => location.hash);
        const params = new URLSearchParams(hash.split('?')[1]);
        assert.equal(params.get('tab'), 'plan');
        assert.equal(params.get('origin'), '上海');
        assert.equal(params.get('destination'), city);
        assert.equal(params.get('departureDate'), '2026-12-15');
        assert.equal(params.get('departureDateEnd'), '2026-12-20');
        assert.equal(params.get('returnDate'), roundTrip ? '2026-12-15' : null);
        assert.equal(params.get('returnDateEnd'), roundTrip ? '2026-12-20' : null);
        console.log(`PASS ${mobile ? 'mobile tap' : 'desktop click'} ${city}: ${roundTrip ? 'round trip' : 'one way'} planning`);
      }
    }
  } finally {
    await browser?.close();
    await new Promise(resolveClose => server.httpServer.close(resolveClose));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
