// Build first. Exercise real canvas label taps without a live backend.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { tmpdir } = require('node:os');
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
        window.__mapChart = chart;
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
        let point = await locateLabel(city);
        // 背景是中国地图：geo 组件加载 34 个省级区域（ECharts 另补南海诸岛共 35 个），航线节点经纬度落在 geo 坐标系上。
        const mapBackground = await page.evaluate(() => {
          const chart = window.__mapChart;
          const geoView = chart._componentsViews.find(view => view.type === 'geo');
          return {
            map: chart.getOption().geo?.[0]?.map,
            regions: geoView?.__model?.coordinateSystem?.regions?.length ?? 0,
            seriesCoordSys: chart.getModel().getSeriesByIndex(0).coordinateSystem?.type,
          };
        });
        assert.equal(mapBackground.map, 'china', 'flight map must draw the China map as background');
        assert.equal(mapBackground.regions, 35, 'China map must load all 34 provincial regions plus 南海诸岛');
        assert.equal(mapBackground.seriesCoordSys, 'geo', 'route nodes must sit on the geo coordinate system');
        if (mobile && city === '北京') {
          const mapLayout = await page.evaluate(() => {
            const container = document.querySelector('.echarts-for-react');
            const geoView = window.__mapChart._componentsViews.find(view => view.type === 'geo');
            const rect = geoView.__model.coordinateSystem.getViewRect();
            return { width: container.clientWidth, viewportWidth: window.innerWidth, height: container.clientHeight, viewHeight: rect.height };
          });
          assert.ok(mapLayout.height <= mapLayout.viewportWidth, 'mobile map height must follow its width instead of 70vh');
          assert.ok(mapLayout.viewHeight / mapLayout.height >= 0.7, 'China map must fill most of the mobile chart height without large vertical gaps');
          const beforeZoom = await page.evaluate(() => window.__mapChart.getOption().geo[0].zoom);
          const bounds = await page.$eval('.echarts-for-react', el => {
            const rect = el.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          });
          const cdp = await page.target().createCDPSession();
          const fingers = distance => [{ x: bounds.x - distance, y: bounds.y, id: 0 }, { x: bounds.x + distance, y: bounds.y, id: 1 }];
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(30) });
          for (const distance of [32, 34, 36]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(distance) });
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await cdp.detach();
          await page.waitForFunction(zoom => window.__mapChart.getOption().geo[0].zoom > zoom, {}, beforeZoom);
          assert.equal(await page.$('[data-testid="flight-map-selection"] button[aria-label="规划路线"]'), null, 'pinch zoom must not select a city');
          point = await locateLabel(city);
          const beforePan = await page.evaluate(() => window.__mapChart.getOption().geo[0].center);
          // Pan from the visible graph interior, not a label which may lie outside
          // GraphView's roam rectangle after pinch/force layout. Keep real input frame-paced.
          const panPoint = await page.evaluate(() => {
            const chart = window.__mapChart;
            const bounds = document.querySelector('.echarts-for-react').getBoundingClientRect();
            const rect = chart._chartsViews[0].group.getBoundingRect().clone(); rect.applyTransform(chart._chartsViews[0].group.transform);
            const left = Math.max(bounds.left + rect.x, bounds.left, 0);
            const right = Math.min(bounds.left + rect.x + rect.width, bounds.right, innerWidth);
            const top = Math.max(bounds.top + rect.y, bounds.top, 0);
            const bottom = Math.min(bounds.top + rect.y + rect.height, bounds.bottom, innerHeight);
            if (right - left < 40 || bottom - top < 40) throw new Error('No visible graph area for a pan');
            return { x: (left + right) / 2, y: (top + bottom) / 2 };
          });
          const nextFrame = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => done())));
          const pan = await page.target().createCDPSession();
          await pan.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...panPoint, id: 0 }] });
          await nextFrame();
          const panStart = await page.evaluate(() => {
            const geoView = window.__mapChart._componentsViews.find(view => view.type === 'geo');
            return geoView?._mapDraw?._controller?._dragging;
          });
          assert.equal(panStart, true, 'the real touch must enter map roaming before moves');
          for (const offset of [6, 12, 18]) {
            await pan.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: panPoint.x + offset, y: panPoint.y + offset, id: 0 }] });
            await nextFrame();
          }
          await pan.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await pan.detach();
          try {
            await page.waitForFunction(center => JSON.stringify(window.__mapChart.getOption().geo[0].center) !== JSON.stringify(center), {}, beforePan);
          } catch (error) {
            console.error('Map pan diagnostics', await page.evaluate(({ point, panStart }) => {
              const chart = window.__mapChart;
              const view = chart._chartsViews[0];
              const bounds = document.querySelector('.echarts-for-react').getBoundingClientRect();
              const rect = view.group.getBoundingRect().clone(); rect.applyTransform(view.group.transform);
              return { point, panStart, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                local: { x: point.x - bounds.left, y: point.y - bounds.top }, center: chart.getOption().geo[0].center };
            }, { point: panPoint, panStart }));
            throw error;
          }
          assert.equal(await page.$('[data-testid="flight-map-selection"] button[aria-label="规划路线"]'), null, 'panning must not select a city');
          point = await locateLabel(city);
        }
        assert.ok(point.x > 0 && point.x < (mobile ? 390 : 1280) && point.y > 0 && point.y < (mobile ? 844 : 900), `label ${city} must be on screen`);
        if (mobile) {
          const before = await page.evaluate(() => {
            const chart = window.__mapChart;
            const option = chart.getOption();
            const series = chart.getModel().getSeriesByIndex(0);
            return { draggable: option.series[0].draggable, tooltip: option.tooltip[0].show,
              focus: option.series[0].emphasis.focus, symbolSize: option.series[0].data?.[1]?.symbolSize ?? option.series[0].nodes[1].symbolSize,
              zoom: option.geo[0].zoom, center: option.geo[0].center,
              positions: Array.from({ length: series.getData().count() }, (_, i) => series.getData().getItemLayout(i)) };
          });
          assert.equal(before.draggable, false, 'mobile gestures pan the map, not individual nodes');
          assert.equal(before.tooltip, false, 'mobile tooltips must not obscure the map');
          assert.equal(before.focus, 'none', 'other routes must remain visible');
          assert.ok(before.symbolSize >= 24, 'mobile node touch targets must be larger than the old 6px mark');
          await page.touchscreen.tap(point.x, point.y);
          await page.waitForFunction(name => document.querySelector('[data-testid="flight-map-selection"]')?.textContent.includes(name), {}, city);
          // 地图按宽度适配后仍有高度，若「规划路线」仍放在地图下方会被顶出屏幕；选中后它必须固定可见在视口内。
          const planButtonVisible = await page.$eval('[data-testid="flight-map-selection"] button[aria-label="规划路线"]', btn => {
            const rect = btn.getBoundingClientRect();
            return rect.top >= 0 && rect.left >= 0 && rect.bottom <= window.innerHeight && rect.right <= window.innerWidth;
          });
          assert.ok(planButtonVisible, 'selected city plan-route button must stay visible in the viewport');
          assert.ok((await page.evaluate(() => location.hash)).startsWith('#/flight-map?'), 'a city tap selects without navigating');
          const after = await page.evaluate(() => {
            const chart = window.__mapChart;
            const option = chart.getOption();
            const data = chart.getModel().getSeriesByIndex(0).getData();
            return { zoom: option.geo[0].zoom, center: option.geo[0].center,
              positions: Array.from({ length: data.count() }, (_, i) => data.getItemLayout(i)) };
          });
          assert.deepEqual(after, { zoom: before.zoom, center: before.center, positions: before.positions }, 'selection must preserve map layout and viewport');
          assert.equal(await page.$('.ant-drawer-mask'), null, 'selection must not block the map with a drawer');
          assert.equal(await page.evaluate(() => {
            const data = window.__mapChart.getModel().getSeriesByIndex(0).getData();
            return Array.from({ length: data.count() }, (_, i) => data.getItemGraphicEl(i)).some(el => el.currentStates.includes('blur'));
          }), false, 'unselected cities must not be dimmed');
          if (city === '北京') {
            await page.screenshot({ path: resolve(tmpdir(), `mobile-map-selection-local-${process.pid}.png`) });
            await page.click('[data-testid="flight-map-selection"] button[aria-label="取消选择"]');
            await page.waitForFunction(() => !document.querySelector('[data-testid="flight-map-selection"]')?.textContent.includes('上海 → 北京'));
            // Let the explicit 300ms duplicate-touch guard expire before selecting again.
            await new Promise(done => setTimeout(done, 320));
            await page.$eval('.echarts-for-react', el => el.scrollIntoView({ block: 'center' }));
            point = await locateLabel(city);
            await page.touchscreen.tap(point.x, point.y);
            await page.waitForFunction(() => document.querySelector('[data-testid="flight-map-selection"]')?.textContent.includes('上海 → 北京'));
          }
          await page.click('[data-testid="flight-map-selection"] button[aria-label="规划路线"]');
        } else await page.mouse.click(point.x, point.y);
        try {
          await page.waitForFunction(() => location.hash.startsWith('#/route-planner?'), { timeout: 3000 });
        } catch (error) {
          console.error('Navigation failed:', await page.evaluate(() => ({ hash: location.hash })));
          throw error;
        }
        const hash = await page.evaluate(() => location.hash);
        const params = new URLSearchParams(hash.split('?')[1]);
        const decodeCity = value => value?.startsWith('.') ? Buffer.from(value.slice(1), 'base64url').toString('utf8') : value;
        assert.equal(params.get('t'), 'plan');
        assert.equal(decodeCity(params.get('o')), '上海');
        assert.equal(decodeCity(params.get('d')), city);
        assert.equal(params.get('a'), '261215');
        assert.equal(params.get('b'), '261220');
        assert.equal(params.get('c'), roundTrip ? '261215' : null);
        assert.equal(params.get('e'), roundTrip ? '261220' : null);
        console.log(`PASS ${mobile ? 'mobile tap' : 'desktop click'} ${city}: ${roundTrip ? 'round trip' : 'one way'} planning`);
      }
    }
  } finally {
    await browser?.close();
    await new Promise(resolveClose => server.httpServer.close(resolveClose));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
