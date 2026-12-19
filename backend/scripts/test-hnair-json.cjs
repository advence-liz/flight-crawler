const assert = require('node:assert/strict');
const { before, after, describe, it } = require('node:test');
const { resolve, join } = require('node:path');
const { mkdtempSync, rmSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const vm = require('node:vm');
const ts = require('typescript');
require('ts-node').register({ transpileOnly: true, project: resolve(__dirname, '../tsconfig.json') });
const { DataSource } = require('typeorm');
const puppeteer = require('puppeteer');
const { browserPath, safeEnv } = require('../../scripts/project.cjs');
const { CrawlerService } = require('../src/modules/crawler/crawler.service');
const { readSchedule } = require('../src/modules/crawler/hnair-json');
const { FlightService } = require('../src/modules/flight/flight.service');
const { Flight } = require('../src/modules/flight/entities/flight.entity');
const { Airport } = require('../src/modules/flight/entities/airport.entity');
const { QueryCache } = require('../src/modules/route/entities/query-cache.entity');

const query = { orig: 'PEK', fltDate: '20261216', rightsType: ['666', '2666'] };
const row = { flightNo: 'Y87501', depCity: '北京首都', depAirPort: 'PEK', arrCity: '上海浦东', arrAirPort: 'PVG', flightDate: '20261216', depTime: '23:30', arrTime: '01:20', cardType: '2666' };
const endpoint = 'https://app.hnair.com/trip/flyPlus/rightsSearch';
const airportEndpoint = 'https://app.hnair.com/mapp/webservice/v2/common/airport/getAirportCityList';
const html = `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<button class="dep-box" onclick="document.querySelector('.hna-airport-modal').style.display='block'">请选择出发地</button>
<div class="am-modal-wrap hna-airport-modal" style="display:none"><span>加载中</span></div>
<button class="date-box" onclick="document.querySelector('.hna-calendar-container').style.display='block'">日期</button>
<div class="hna-calendar-container" style="display:none"><div class="cell" data-date="20261216" onclick="this.parentElement.style.display='none'">16</div></div>
<span onclick="cards.push('666')">666权益卡航班</span><span onclick="cards.push('2666')">2666权益卡航班</span>
<button onclick="fetch('${endpoint}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({data:{orig:'PEK',fltDate:'20261216',rightsType:cards}})}).catch(()=>{})">查询航班</button>
<script>const cards=[];fetch('${airportEndpoint}').then(r=>r.json()).then(()=>setTimeout(()=>{const option=document.createElement('div');option.className='item';option.innerHTML='<span>北京首都</span>';option.onclick=()=>option.parentElement.style.display='none';document.querySelector('.hna-airport-modal').replaceChildren(option);},50));</script>`;
const fixtures = [
  { name: 'success', body: { success: true, data: { flights: [row] } }, count: 1 },
  { name: 'successful empty', body: { success: true, data: { flights: [] } }, count: 0 },
  { name: 'TP00009', body: { success: false, errorCode: 'TP00009' }, count: 0 },
  { name: 'signature failure', body: { success: false, errorCode: 'E00001' } },
  { name: 'risk rejection', body: { success: false, errorCode: 'E000163' } },
  { name: 'forbidden', status: 403, body: {} },
  { name: 'rate limit', status: 429, body: {} },
  { name: 'malformed JSON', raw: '{invalid', errorCode: 'invalid_json' },
  { name: 'missing schema', body: { success: true, data: {} }, errorCode: 'invalid_schema' },
  { name: 'network failure', abort: true },
  { name: 'cancellation', cancel: true },
];

describe('legacy DOM parsers preserve Beijing wall time regardless of host TZ', () => {
  const file = resolve(__dirname, '../src/modules/crawler/crawler.service.ts');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const parsers = {};
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ['parseDatetime', 'parseTime'].includes(node.name.getText(source))) {
      const module = { exports: {} };
      const output = ts.transpileModule(`module.exports = ${node.initializer.getText(source)}`, { compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS } }).outputText;
      vm.runInNewContext(output, { module, Date });
      parsers[node.name.getText(source)] = module.exports;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  for (const tz of ['UTC', 'Asia/Shanghai', 'America/Los_Angeles']) it(tz, () => {
    const original = process.env.TZ;
    process.env.TZ = tz;
    try {
      const departure = parsers.parseDatetime('2026-12-16', '07:30', true);
      assert.equal(departure.toISOString(), '2026-12-16T07:30:00.000Z');
      const lateDeparture = parsers.parseDatetime('2026-12-31', '23:30', true);
      assert.equal(parsers.parseDatetime('2026-12-31', '01:20', false, lateDeparture).toISOString(), '2027-01-01T01:20:00.000Z');
      assert.equal(parsers.parseTime('07:30', '2026-12-16').toISOString(), '2026-12-16T07:30:00.000Z');
      assert.equal(parsers.parseTime('07:30:01', '2026-12-16').toISOString(), '2026-12-16T07:30:01.000Z');
    } finally { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; }
  });
});

describe('JSON schedule: real Chrome, fully intercepted network, disposable SQLite', { timeout: 80000 }, () => {
  let browser;
  let db;
  let directory;
  let service;
  let deadline;
  const unexpectedRequests = [];
  before(async () => {
    browser = await puppeteer.launch({ executablePath: browserPath(), headless: true, env: safeEnv(), timeout: 20000 });
    deadline = setTimeout(() => void browser.close(), 60000);
    directory = mkdtempSync(join(tmpdir(), 'flight-json-regression-'));
    db = await new DataSource({ type: 'sqlite', database: join(directory, 'fixture.db'), synchronize: true, entities: [Flight, Airport, QueryCache] }).initialize();
    service = new FlightService(db.getRepository(Flight), db.getRepository(Airport), db.getRepository(QueryCache));
  });
  after(async () => {
    clearTimeout(deadline);
    await db?.destroy();
    if (directory) rmSync(directory, { recursive: true, force: true });
    await browser?.close();
    assert.deepEqual(unexpectedRequests, []);
    assert(browser.process().exitCode !== null || browser.process().signalCode !== null);
  });
  for (const fixture of fixtures) it(`${fixture.name}: no fallback, retry or data loss`, async () => {
    await db.getRepository(Flight).clear();
    await db.getRepository(Flight).save({ flightNo: 'HU0001', origin: '北京首都', destination: '深圳', departureTime: new Date('2026-12-16T08:00:00Z'), arrivalTime: new Date('2026-12-16T10:00:00Z'), cardType: '666权益卡航班', crawledAt: new Date() });
    process.env.CRAWLER_STRATEGY = 'json';
    const crawler = Object.assign(Object.create(CrawlerService.prototype), { browser, activeJsonQueries: new Set() });
    const originalContext = browser.createBrowserContext.bind(browser);
    const contexts = [];
    let posts = 0;
    browser.createBrowserContext = async () => {
      const context = await originalContext(); contexts.push(context);
      const originalPage = context.newPage.bind(context);
      context.newPage = async () => {
        const page = await originalPage();
        await page.setRequestInterception(true);
        page.on('request', request => {
          if (request.url() === 'https://m.hnair.com/hnams/plusMember/ableAirlineQuery') {
            void request.respond({ status: 200, contentType: 'text/html', body: html }); return;
          }
          if (request.url() === airportEndpoint) {
            void request.respond({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' }, body: JSON.stringify({ success: true, data: { sortObj: { airportList: [{ displayName: '北京首都', code: 'PEK' }, { displayName: '北京大兴', code: 'PKX' }] } } }) }); return;
          }
          if (request.url() !== endpoint) { unexpectedRequests.push(new URL(request.url()).pathname); void request.abort(); return; }
          const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'content-type': 'application/json' };
          if (request.method() === 'OPTIONS') { void request.respond({ status: 204, headers }); return; }
          posts++;
          if (fixture.cancel) { for (const controller of crawler.activeJsonQueries) controller.abort(); return; }
          if (fixture.abort) { void request.abort('failed'); return; }
          void request.respond({ status: fixture.status || 200, headers, body: fixture.raw || JSON.stringify(fixture.body) });
        });
        return page;
      };
      return context;
    };
    try {
      const refresh = crawler.crawlFlightsByDate('北京首都', '2026-12-16', ['666权益卡航班', '2666权益卡航班'])
        .then(flights => service.replaceFlightsByOriginAndDate('北京首都', '2026-12-16', flights));
      if (fixture.count === undefined) {
        // Deterministic parse/schema failures now preserve their structured code instead of schedule_query_failed.
        if (fixture.errorCode) await assert.rejects(refresh, { code: fixture.errorCode });
        else await assert.rejects(refresh, /schedule_(query_(failed|aborted)|upstream_rejected|network_failure)/);
        assert.equal((await db.getRepository(Flight).find())[0].flightNo, 'HU0001');
      } else {
        await refresh;
        assert.equal(await db.getRepository(Flight).count(), fixture.count);
        if (fixture.count) {
          const saved = (await db.getRepository(Flight).find())[0];
          assert.equal(saved.flightNo, 'Y87501');
          assert.equal(saved.has666Card, false);
          assert.equal(saved.has2666Card, true);
          assert.equal(saved.arrivalTime.toISOString(), '2026-12-17T01:20:00.000Z');
        }
      }
      assert.equal(posts, 1);
      assert.equal(crawler.activeJsonQueries.size, 0);
      // Successful queries keep their warm context for reuse; failures discard it.
      assert.equal(browser.browserContexts().length, fixture.count === undefined ? 1 : 2);
      for (const context of contexts) assert.equal(context.closed, fixture.count === undefined);
    } finally { browser.createBrowserContext = originalContext; for (const context of contexts) await context.close().catch(() => {}); }
  });
  for (const mode of ['timeout', 'cancel', 'close']) it(`reader ${mode}: removes listeners`, async () => {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const controller = new AbortController();
    let posts = 0;
    await page.setRequestInterception(true);
    page.on('request', request => {
      if (request.url() !== endpoint) { unexpectedRequests.push(new URL(request.url()).pathname); void request.abort(); return; }
      if (request.method() === 'OPTIONS') {
        void request.respond({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } }); return;
      }
      posts++;
      if (mode === 'cancel') controller.abort();
      if (mode === 'close') void page.close();
    });
    const names = ['request', 'response', 'requestfailed', 'close', 'error'];
    const before = names.map(name => page.listenerCount(name));
    try {
      await assert.rejects(readSchedule(page, () => page.evaluate((data, url) => {
        void fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data }) }).catch(() => {});
      }, query, endpoint), query, { timeoutMs: 1000, signal: controller.signal }), { message: mode === 'cancel' ? 'aborted' : mode === 'close' ? 'page_closed' : 'timeout' });
      assert.equal(posts, 1);
      names.forEach((name, i) => assert(page.listenerCount(name) <= before[i]));
    } finally { await context.close(); }
  });
});
