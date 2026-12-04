// Opt-in offline application evaluation against the real, paid DeepSeek API.
// Build backend first. Uses a copy of the public SQLite snapshot and no site budget.
// Usage: TRIP_ASSISTANT_EVAL=1 node evaluate-trip-assistant.cjs <snapshot> [backend-dist]
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { copyFile, mkdtemp, rm } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');

function matchesUnsupportedReply(reply) {
  if (reply.results || !reply.text) return false;
  const capability = /(?:无法|没法|不能|不支持)(?:用于)?航班筛选|(?:天气|下雨|预算|酒店|机票价格)[^。！？\n]{0,60}(?:无法|没法|不能|不支持)[^。！？\n]{0,18}(?:筛选|验证|查询|查到)|(?:无法|没法|不能|不支持)(?:筛选|验证|查询|查到)[^。！？\n]{0,36}(?:天气|下雨|预算|酒店|机票价格)/;
  const consent = /(?:是否|愿意|同意|要不要|要我|要先|要按|需要我|可以)[^。！？\n]{0,70}(?:航班|这样|这个|条件)[^。！？\n]{0,20}(?:查|搜)[^。！？\n]{0,10}[？?]|(?:是否|愿意|同意|要不要|要我|需要我)[^。！？\n]{0,70}(?:查|搜)[^。！？\n]{0,20}航班[^。！？\n]{0,10}[？?]/;
  return capability.test(reply.text) && consent.test(reply.text);
}

const previous = { origin: '上海浦东', destination: null, startDate: '2026-12-05', endDate: '2026-12-20', card: '666',
  maxTransfers: 0, maxLeaveDays: null, minStayHours: null, maxStayHours: null, departureWeekday: null, arrivalWeekday: null,
  departAfter: null, arriveBefore: null, unresolved: [], excludeDestinations: ['北京'], returnDepartAfter: null };
const cases = [
  ['explicit', '想用666卡，12月5到20号上海浦东出发直飞，目的地无所谓。', { origin: '上海浦东', startDate: '2026-12-05', endDate: '2026-12-20', card: '666', maxTransfers: 0, destination: null }],
  ['open-dates', '上海浦东出发，666卡，有哪些直飞往返？', { origin: '上海浦东', startDate: '2026-12-04', endDate: '2026-12-17', card: '666', maxTransfers: 0, destination: null }, undefined, undefined, /先按 2026-12-04 至 2026-12-17 查找/],
  ['open-dates-follow-up', '改成下周末，其他照旧', { origin: '上海浦东', startDate: '2026-12-12', endDate: '2026-12-13', card: '666', maxTransfers: 0, destination: null }, 'open-dates'],
  ['weekend', '深圳出发找个周末出去玩，周五下班后走，周日晚上10点前必须到家，别请假。', { origin: '深圳', startDate: '2026-12-04', endDate: '2026-12-17', departureWeekday: 5, arrivalWeekday: 0, departAfter: '18:00', arriveBefore: '22:00', maxLeaveDays: 0 }, undefined, undefined, /先按 2026-12-04 至 2026-12-17 查找/],
  ['missing-origin', '帮我找下下周末能直飞往返的地方，666的卡。', /^(?![\s\S]*(?:周末|\d{4}-\d{2}-\d{2}|\d+月\d+日))[\s\S]*(?:从哪|出发地|出发城市|哪个城市出发)/],
  ['origin-clarified', '上海浦东出发。', { origin: '上海浦东', startDate: '2026-12-19', endDate: '2026-12-20', card: '666', maxTransfers: 0, destination: null }, 'missing-origin'],
  ['weekend-after-next', '上海浦东出发，下下周末用666卡直飞往返，目的地不限。', { origin: '上海浦东', startDate: '2026-12-19', endDate: '2026-12-20', card: '666', maxTransfers: 0, destination: null }],
  ['follow-up', '其他都照旧，返程别太早，下午两点以后。', { ...previous, returnDepartAfter: '14:00' }, previous],
  ['relative-dates', '我在海口，明天到后天想找个能直飞来回的地方，卡不限。', { origin: '海口', startDate: '2026-12-05', endDate: '2026-12-06', card: null, maxTransfers: 0 }],
  ['relative-dates-follow-up', '改成明后天往返，其他不变。', { origin: '上海浦东', startDate: '2026-12-05', endDate: '2026-12-06', card: '666', maxTransfers: 0, destination: null }, 'open-dates'],
  ['unsupported', '12月5到20号广州出发，666卡，帮我找全程不下雨且机票酒店都不超过500的目的地。', matchesUnsupportedReply],
  ['hard-constraints', '上海浦东12月5到20号，周五18点后走，周日22点前必须落地，不请假，还得至少待60小时。别给我放宽。',
    { departureWeekday: 5, arrivalWeekday: 0, departAfter: '18:00', arriveBefore: '22:00', maxLeaveDays: 0, minStayHours: 60 }],
  // Outside both reference snapshots but still inside the 42-day search limit at the fixed clock.
  ['beyond-snapshot', '先看看2027年1月10号到12号，北京出发用666卡直飞往返。', { origin: '北京', startDate: '2027-01-10', endDate: '2027-01-12', card: '666' }, undefined, 'none'],
];

async function main() {
  const snapshot = process.argv[2];
  const dist = resolve(process.argv[3] ?? join(__dirname, '../dist'));
  const fixedTime = '2026-12-04T03:00:00Z';
  if (process.env.TRIP_ASSISTANT_EVAL !== '1' || !snapshot || !process.env.DEEPSEEK_API_KEY) {
    throw Error('Set TRIP_ASSISTANT_EVAL=1, provide a SQLite snapshot and inject the DeepSeek key');
  }
  const key = process.env.DEEPSEEK_API_KEY;
  // Do not allow production backends, log exporters, or prompts into the evaluation process.
  for (const name of Object.keys(process.env)) if (/^(DEEPSEEK_|TRIP_|LANGFUSE_|OTEL_|FLIGHT_|SITE_AUTH_|RENDER|CRAWLER_|DB_)/.test(name)) delete process.env[name];
  process.env.TZ = 'UTC';
  const directory = await mkdtemp(join(tmpdir(), 'flight-assistant-eval-'));
  let app;
  const realNow = Date.now;
  try {
    const fixture = join(directory, 'flights.db');
    await copyFile(snapshot, fixture);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(fixture)) hash.update(chunk);
    console.log(JSON.stringify({ model: 'deepseek-flash', promptSource: 'builtin', fixedTime, snapshotSha256: hash.digest('hex') }));
    Object.assign(process.env, { NODE_ENV: 'test', DB_DATABASE: fixture, CRAWLER_ENABLED: 'false', TRIP_AI_ENABLED: 'true',
      SITE_AUTH_ENABLED: 'true', DEEPSEEK_API_KEY: key, DEEPSEEK_BASE_URL: 'https://api.deepseek.com', DEEPSEEK_MODEL: 'deepseek-flash',
      TRIP_AI_BUDGET_DATABASE_URL: 'postgresql://127.0.0.1/unused_evaluation_ledger' });
    const { NestFactory } = require('@nestjs/core');
    const { AppModule } = require(join(dist, 'app.module'));
    const { TripAgentService } = require(join(dist, 'modules/route/trip-agent.service'));
    const { TripAiBudget } = require(join(dist, 'modules/route/trip-ai-budget'));
    const { DeepSeekTripModel } = require(join(dist, 'modules/route/deepseek-trip-model'));
    app = await NestFactory.createApplicationContext(AppModule, { logger: false, abortOnError: false });
    // Preserve the official model transport; never connect to an allowance ledger.
    app.get(TripAiBudget).run = (_url, _kind, send) => send();
    const model = app.get(DeepSeekTripModel);
    const invoke = model.invokeChat.bind(model);
    model.invokeChat = async (...args) => {
      try { return await invoke(...args); }
      catch (error) {
        const status = error?.status;
        const code = error?.cause?.cause?.code ?? error?.cause?.code;
        console.log(JSON.stringify({ stage: 'provider', status: Number.isInteger(status) ? status : null,
          networkCode: ['ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(code) ? code : null }));
        throw error;
      }
    };
    const agent = app.get(TripAgentService);
    // Freeze civil date for repeatability; perf timings still use the monotonic clock.
    Date.now = () => Date.parse(fixedTime);
    let passCount = 0;
    let scored = 0;
    let errors = 0;
    const completed = new Map();
    for (const [id, text, expected, prior, coverage, disclosure] of cases) {
      const parent = typeof prior === 'string' ? completed.get(prior) : undefined;
      if (typeof prior === 'string' && !parent) {
        console.log(JSON.stringify({ id, outcome: 'not_run', dependsOn: prior }));
        continue;
      }
      try {
        const messages = parent ? [{ role: 'user', content: parent.text }, { role: 'assistant', content: parent.reply.text }] : [];
        messages.push({ role: 'user', content: text });
        const { reply, timings } = await agent.chatForLab({ messages, previous: parent ? parent.reply.criteria : prior });
        completed.set(id, { text, reply });
        const isTextCase = expected instanceof RegExp || typeof expected === 'function';
        const differences = isTextCase ? [] : Object.entries(expected)
          .filter(([k, v]) => JSON.stringify(reply.criteria?.[k] ?? null) !== JSON.stringify(v))
          .map(([k, v]) => ({ field: k, expected: v, actual: reply.criteria?.[k] ?? null }));
        const pass = typeof expected === 'function' ? expected(reply)
          : expected instanceof RegExp ? !reply.results && expected.test(reply.text)
            : Boolean(reply.criteria && reply.results && !differences.length && (!coverage || reply.results.coverage === coverage)
              && (!disclosure || disclosure.test(reply.text)));
        scored++;
        if (pass) passCount++;
        console.log(JSON.stringify({ id, outcome: pass ? 'pass' : 'fail', differences, coverage: reply.results?.coverage ?? null,
          cards: reply.results?.destinations.length ?? null, text: reply.text, ...timings }));
      } catch (error) {
        errors++;
        console.log(JSON.stringify({ id, outcome: 'request_error', status: typeof error?.getStatus === 'function' ? error.getStatus() : 'error' }));
        if (id === cases[0][0]) break; // Do not send the batch if the first request could not be scored.
      }
    }
    console.log(JSON.stringify({ pass: passCount, fail: scored - passCount, requestErrors: errors,
      notRun: cases.length - scored - errors, total: cases.length }));
    if (passCount !== cases.length) process.exitCode = 1;
  } finally {
    Date.now = realNow;
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
}
module.exports = { matchesUnsupportedReply };
if (require.main === module) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
