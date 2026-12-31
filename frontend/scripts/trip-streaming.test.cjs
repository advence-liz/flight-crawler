/* eslint-env node */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const frontend = createRequire(resolve(__dirname, '../package.json'));
const ts = frontend('typescript');
const compileModule = (file, globals) => {
  const compiled = { exports: {} };
  runInNewContext(ts.transpileModule(readFileSync(resolve(__dirname, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { module: compiled, exports: compiled.exports, ...globals });
  return compiled.exports;
};
const baseGlobals = { ReadableStream, TextDecoder, AbortController, AbortSignal, URLSearchParams, fetch, Error, DOMException,
  JSON, setTimeout, clearTimeout };
const abortSignal = compileModule('../src/api/abort-signal.ts', { ...baseGlobals, require: () => ({}) });
const siteAuth = { SiteRequestError: class extends Error { constructor(status, message) { super(message); this.status = status; } } };
const compiled = compileModule('../src/api/trip-chat-transport.ts', { ...baseGlobals,
  require: id => id === './abort-signal' ? abortSignal : id === './site-auth' ? siteAuth : ({}) });
const { createTripChatTransport, tripMessageText } = compiled;
const message = { id: 'request-1', role: 'user', metadata: { sessionId: null }, parts: [{ type: 'text', text: '查询航班' }] };
const final = { sessionId: 'session-1', message: { id: 'request-1', text: '查询航班' }, reply: { text: '最终回答', unverifiedConstraints: [] } };
const event = data => `data: ${JSON.stringify(data)}\r\n\r\n`;
function fixture(parts, closed = true) {
  let controller;
  const body = new ReadableStream({ start(c) { controller = c; for (const part of parts) c.enqueue(new TextEncoder().encode(part)); if (closed) c.close(); } });
  return { response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }), controller };
}
async function collect(transport, signal) {
  const stream = await transport.sendMessages({ messages: [message], abortSignal: signal, trigger: 'submit-message' });
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}
test('delivers real deltas before completion, handles split Unicode/SSE and authoritative final text', async () => {
  assert.equal(typeof createTripChatTransport, 'function');
  const pending = fixture([event({ type: 'start' }), event({ type: 'progress', stage: 'searching' }), event({ type: 'text-delta', delta: '初步' })], false);
  const transport = createTripChatTransport({ fetch: async () => pending.response, send: async () => { throw new Error('must not fallback'); } });
  const reader = (await transport.sendMessages({ messages: [message] })).getReader();
  let delta;
  while (!delta) { const { value } = await reader.read(); if (value.type === 'text-delta') delta = value.delta; }
  assert.equal(delta, '初步');
  const bytes = new TextEncoder().encode(event({ type: 'result', ...final }));
  for (let i = 0; i < bytes.length; i++) pending.controller.enqueue(bytes.slice(i, i + 1));
  pending.controller.close();
  const chunks = [];
  for (;;) { const next = await reader.read(); if (next.done) break; chunks.push(next.value); }
  const data = chunks.find(c => c.type === 'data-flight-search');
  assert.equal(data.data.text, '最终回答');
  assert.equal(tripMessageText({ parts: [{ type: 'text', text: '初步' }, data] }), '最终回答');
  assert.ok(chunks.some(c => c.type === 'message-metadata' && c.messageMetadata.sessionId === 'session-1'));
  assert.equal(chunks.at(-1).type, 'finish');
});
test('unsupported stream falls back once with exactly the same message ID', async () => {
  let calls = 0;
  const chunks = await collect(createTripChatTransport({ fetch: async () => new Response('{}', { status: 404 }), send: async input => { calls++; assert.equal(input.id, message.id); return final; } }));
  assert.equal(calls, 1); assert.equal(chunks.at(-1).type, 'finish');
});
test('broken accepted stream recovers persisted result without another POST', async () => {
  let sends = 0;
  const chunks = await collect(createTripChatTransport({ fetch: async () => fixture([event({ type: 'text-delta', delta: '初步' })]).response,
    get: async () => ({ sessionId: final.sessionId, turns: [final] }), send: async () => { sends++; return final; } }));
  assert.equal(sends, 0); assert.equal(chunks.find(c => c.type === 'data-flight-search').data.text, final.reply.text);
});
test('broken stream with no saved turn never automatically invokes the model again', async () => {
  let sends = 0;
  await assert.rejects(collect(createTripChatTransport({ fetch: async () => fixture([]).response, get: async () => ({ sessionId: null, turns: [] }),
    send: async () => { sends++; return final; } })), /尚未确认完成/);
  assert.equal(sends, 0);
});
for (const status of [401, 403, 409, 429, 500, 503]) test(`HTTP ${status} never starts a fallback request`, async () => {
  let sends = 0;
  await assert.rejects(collect(createTripChatTransport({ fetch: async () => new Response(JSON.stringify({ message: '拒绝' }), { status }), send: async () => { sends++; return final; } })));
  assert.equal(sends, 0);
});
test('server error event is not retried', async () => {
  let sends = 0;
  await assert.rejects(collect(createTripChatTransport({ fetch: async () => fixture([event({ type: 'error', message: '模型失败' })]).response,
    send: async () => { sends++; return final; } })), /模型失败/);
  assert.equal(sends, 0);
});
test('user stop does not trigger recovery', async () => {
  let sends = 0;
  const abort = new AbortController();
  await assert.rejects(collect(createTripChatTransport({ fetch: async () => { abort.abort(); throw abort.signal.reason; }, send: async () => { sends++; return final; } }), abort.signal));
  assert.equal(sends, 0);
});
test('stop before a delayed unsupported response never sends a JSON fallback', async () => {
  const abort = new AbortController(); let sends = 0;
  await assert.rejects(collect(createTripChatTransport({ fetch: async () => { abort.abort(); return new Response('{}', { status: 501 }); },
    send: async () => { sends++; return final; } }), abort.signal));
  assert.equal(sends, 0);
});
test('unknown network failure never automatically starts another model request', async () => {
  let sends = 0;
  await assert.rejects(collect(createTripChatTransport({ fetch: async () => { throw new Error('network'); },
    get: async () => ({ sessionId: null, turns: [] }), send: async () => { sends++; return final; } })), /尚未确认完成/);
  assert.equal(sends, 0);
});
test('oversized stream fails closed without JSON retry', async () => {
  let sends = 0;
  await assert.rejects(collect(createTripChatTransport({ fetch: async () => fixture(['x'.repeat(2 * 1024 * 1024 + 1)]).response,
    send: async () => { sends++; return final; } })), /响应过大/);
  assert.equal(sends, 0);
});
test('stream uses authenticated same-origin POST and never places text in the URL', async () => {
  await collect(createTripChatTransport({ fetch: async (url, options) => {
    assert.equal(url, '/api/routes/ai-trip/conversation/stream');
    assert.equal(options.method, 'POST'); assert.equal(options.credentials, 'same-origin');
    assert.equal(JSON.parse(options.body).id, message.id);
    return fixture([event({ type: 'result', ...final })]).response;
  }, send: async () => { throw new Error('no fallback'); } }));
});
const envelope = (id, payload, requestId = message.id) => event({ id, requestId, event: payload });
test('a newer request aborts old waiting and prevents its late final metadata entering the new turn', async () => {
  const pending = fixture([event({ type: 'text-delta', delta: '旧输出' })], false);
  let requests = 0;
  const transport = createTripChatTransport({ fetch: async () => ++requests === 1 ? pending.response
    : fixture([event({ type: 'result', ...final })]).response, send: async () => { throw new Error('no fallback'); } });
  const old = (await transport.sendMessages({ messages: [message] })).getReader();
  while ((await old.read()).value.type !== 'text-delta') { /* Wait for the actual old partial output. */ }
  const next = collect(transport);
  await assert.rejects(old.read(), /请求已切换/); await next;
  assert.equal(requests, 2);
});
test('discarded foreign frames still count toward transport resource bounds', async () => {
  await assert.rejects(collect(createTripChatTransport({ fetch: async () => fixture([envelope(1, { type: 'start' }, 'foreign').repeat(8193)]).response,
    send: async () => { throw new Error('no fallback'); } })), /响应过大/);
});
test('ordered replay continues from cursor using only authenticated GET and drops duplicates/wrong requests', async () => {
  const calls = [];
  const chunks = await collect(createTripChatTransport({ fetch: async (url, options) => {
    calls.push([url, options]);
    if (options.method === 'POST') return fixture([envelope(1, { type: 'start', sessionId: final.sessionId }), envelope(2, { type: 'text-delta', delta: '初步' })]).response;
    assert.equal(url, '/api/routes/ai-trip/conversation/requests/request-1/stream?after=2&sessionId=session-1');
    assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store');
    return fixture([envelope(99, { type: 'text-delta', delta: '迟到' }, 'other-request'), envelope(2, { type: 'text-delta', delta: '重复' }), envelope(3, { type: 'result', ...final })]).response;
  }, send: async () => { throw new Error('must not POST fallback'); } }));
  assert.equal(calls.length, 2); assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.delta).join(''), '初步');
  assert.equal(chunks.at(-1).type, 'finish');
});
test('sequence gap is recovered from the last contiguous cursor instead of rendering incomplete text', async () => {
  let gets = 0;
  const chunks = await collect(createTripChatTransport({ fetch: async (url, options) => {
    if (options.method === 'POST') return fixture([envelope(1, { type: 'start', sessionId: final.sessionId }), envelope(3, { type: 'text-delta', delta: '丢了前文' })]).response;
    gets++; assert.match(url, /after=1&sessionId=session-1$/);
    return fixture([envelope(2, { type: 'progress', stage: 'searching' }), envelope(3, { type: 'result', ...final })]).response;
  }, send: async () => { throw new Error('no fallback'); } }));
  assert.equal(gets, 1); assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.delta).join(''), final.reply.text);
});
test('expired cursor/storage notice uses completed history only, never another model request', async () => {
  for (const expired of [true, false]) {
    let sends = 0;
    const chunks = await collect(createTripChatTransport({ fetch: async (_, options) => options.method === 'POST'
      ? fixture([envelope(1, { type: 'start', sessionId: final.sessionId }), ...(expired ? [] : [event({ code: 'STREAM_UNAVAILABLE', message: '回放不可用' })])]).response
      : new Response(JSON.stringify({ code: 'CURSOR_EXPIRED' }), { status: 410 }),
      get: async () => ({ sessionId: final.sessionId, turns: [final] }), send: async () => { sends++; return final; } }));
    assert.equal(sends, 0); assert.equal(chunks.at(-1).type, 'finish');
  }
});
test('completed recovery refuses a different current session even if message ID and text match', async () => {
  await assert.rejects(collect(createTripChatTransport({ fetch: async (_, options) => options.method === 'POST'
    ? fixture([envelope(1, { type: 'start', sessionId: 'expected-session' })]).response : new Response('{}', { status: 404 }),
    get: async () => ({ sessionId: 'another-session', turns: [final] }), send: async () => { throw new Error('no fallback'); } })), /会话已切换/);
});


test('tool events build a detailed timeline and suppress duplicate legacy search phases', async () => {
  const chunks = await collect(createTripChatTransport({ fetch: async () => fixture([
    event({ type: 'start' }), event({ type: 'progress', stage: 'answering' }),
    event({ type: 'tool', id: 't1', name: 'search_round_trips', label: '查询航班快照', status: 'running', summary: '上海 出发 · 2026-12-24 至 2026-12-26' }),
    event({ type: 'progress', stage: 'searching' }),
    event({ type: 'tool', id: 't1', name: 'search_round_trips', label: '查询航班快照', status: 'completed', summary: '找到 2 个候选：福州、哈尔滨', outcome: 'ok' }),
    event({ type: 'progress', stage: 'answering' }),
    event({ type: 'tool', id: 't2', name: 'get_weather', label: '气象核验', status: 'running', summary: '福州 · 2026-12-24 至 2026-12-26 · 最高≥20°C' }),
    event({ type: 'tool', id: 't2', name: 'get_weather', label: '气象核验', status: 'completed', summary: '福州 · 不满足日期：2026-12-26', outcome: 'excluded' }),
    event({ type: 'progress', stage: 'answering' }),
    event({ type: 'result', ...final }),
  ]).response, send: async () => { throw new Error('no fallback'); } }));
  const processes = chunks.filter(chunk => chunk.type === 'data-trip-process');
  const last = processes.at(-1).data.steps;
  assert.deepEqual(JSON.parse(JSON.stringify(last.map(step => [step.label, step.status, step.outcome]))), [
    ['查询航班快照', 'completed', 'ok'],
    ['气象核验', 'completed', 'excluded'],
    ['整理回答', 'completed', null],
  ]);
  assert.equal(last[0].detail, '找到 2 个候选：福州、哈尔滨');
  assert.equal(last[1].detail, '福州 · 不满足日期：2026-12-26');
  const runningWeather = processes.map(chunk => chunk.data.steps).find(steps => steps.some(step => step.label === '气象核验' && step.status === 'running'));
  assert.deepEqual(JSON.parse(JSON.stringify(runningWeather?.map(step => step.label))), ['查询航班快照', '气象核验']);
});
test('parallel tool events keep concurrent running steps open until each completes', async () => {
  const chunks = await collect(createTripChatTransport({ fetch: async () => fixture([
    event({ type: 'start' }), event({ type: 'progress', stage: 'answering' }),
    event({ type: 'tool', id: 't1', name: 'search_round_trips', label: '查询航班快照', status: 'running', summary: '上海 出发 · 2026-12-24 至 2026-12-26' }),
    event({ type: 'tool', id: 't2', name: 'get_weather', label: '气象核验', status: 'running', summary: '福州 · 2026-12-24 至 2026-12-26 · 最高≥20°C' }),
    event({ type: 'progress', stage: 'searching' }),
    event({ type: 'tool', id: 't1', name: 'search_round_trips', label: '查询航班快照', status: 'completed', summary: '找到 2 个候选：福州、哈尔滨', outcome: 'ok' }),
    event({ type: 'tool', id: 't2', name: 'get_weather', label: '气象核验', status: 'completed', summary: '福州 · 不满足日期：2026-12-26', outcome: 'excluded' }),
    event({ type: 'progress', stage: 'answering' }),
    event({ type: 'result', ...final }),
  ]).response, send: async () => { throw new Error('no fallback'); } }));
  const snapshots = chunks.filter(chunk => chunk.type === 'data-trip-process').map(chunk => JSON.parse(JSON.stringify(chunk.data.steps.map(step => [step.id, step.status]))));
  assert.ok(snapshots.some(steps => steps.some(([id, status]) => id === 'tool-t1' && status === 'running')
    && steps.some(([id, status]) => id === 'tool-t2' && status === 'running')), 'both parallel tools should be shown as running together');
  const last = snapshots.at(-1);
  assert.deepEqual(last.filter(([id]) => id.startsWith('tool-')), [['tool-t1', 'completed'], ['tool-t2', 'completed']]);
});
test('completed tool turns add a final synthesis step even without a new answering progress event', async () => {
  const chunks = await collect(createTripChatTransport({ fetch: async () => fixture([
    event({ type: 'start' }), event({ type: 'progress', stage: 'answering' }),
    event({ type: 'tool', id: 't1', name: 'get_travel_calendar', label: '核算请假日期', status: 'running', summary: '2026-12-24 至 2026-12-27' }),
    event({ type: 'tool', id: 't1', name: 'get_travel_calendar', label: '核算请假日期', status: 'completed', summary: '2026-12-24 至 2026-12-27 · 无需请假', outcome: 'ok' }),
    event({ type: 'result', ...final }),
  ]).response, send: async () => { throw new Error('no fallback'); } }));
  const last = chunks.filter(chunk => chunk.type === 'data-trip-process').at(-1).data.steps;
  assert.deepEqual(JSON.parse(JSON.stringify(last.map(step => [step.label, step.status, step.outcome]))), [
    ['核算请假日期', 'completed', 'ok'], ['整理回答', 'completed', null],
  ]);
});
test('legacy progress events still render phase steps without tool events', async () => {
  const chunks = await collect(createTripChatTransport({ fetch: async () => fixture([
    event({ type: 'start' }), event({ type: 'progress', stage: 'answering' }), event({ type: 'progress', stage: 'searching' }),
    event({ type: 'progress', stage: 'answering' }), event({ type: 'result', ...final }),
  ]).response, send: async () => { throw new Error('no fallback'); } }));
  const last = chunks.filter(chunk => chunk.type === 'data-trip-process').at(-1).data.steps;
  assert.deepEqual(JSON.parse(JSON.stringify(last.map(step => [step.label, step.status]))), [
    ['整理回答', 'completed'], ['查询航班快照', 'completed'], ['整理回答', 'completed'],
  ]);
});

test('guest transport uses guest stream and replays interrupted turns from the durable guest journal', async () => {
  const calls = [];
  const chunks = await collect(createTripChatTransport({
    fetch: async (url, options) => {
      calls.push([url, options.method]);
      if (options.method === 'POST') return fixture([envelope(1, { type: 'start', sessionId: final.sessionId }), envelope(2, { type: 'text-delta', delta: '初步' })]).response;
      assert.equal(url, '/api/routes/ai-trip/guest/conversation/requests/request-1/stream?after=2&sessionId=session-1');
      return fixture([envelope(3, { type: 'result', ...final })]).response;
    },
    paths: { stream: '/api/routes/ai-trip/guest/conversation/stream', replay: '/api/routes/ai-trip/guest/conversation/requests' },
    get: async () => { throw new Error('guest history must not be queried when replay succeeds'); },
    send: async () => { throw new Error('must not POST fallback'); },
  }));
  assert.deepEqual(calls, [['/api/routes/ai-trip/guest/conversation/stream', 'POST'],
    ['/api/routes/ai-trip/guest/conversation/requests/request-1/stream?after=2&sessionId=session-1', 'GET']]);
  assert.equal(chunks.find(c => c.type === 'data-flight-search').data.text, final.reply.text);
});
test('guest transport falls back to guest history when replay is unavailable', async () => {
  const calls = [];
  const chunks = await collect(createTripChatTransport({
    fetch: async (url, options) => {
      calls.push([url, options.method]);
      if (options.method === 'POST') return fixture([envelope(1, { type: 'start', sessionId: final.sessionId })]).response;
      return new Response(JSON.stringify({ code: 'CURSOR_EXPIRED' }), { status: 410 });
    },
    paths: { stream: '/api/routes/ai-trip/guest/conversation/stream', replay: '/api/routes/ai-trip/guest/conversation/requests' },
    get: async () => ({ sessionId: final.sessionId, turns: [final] }),
    send: async () => { throw new Error('must not POST fallback'); },
  }));
  assert.deepEqual(calls.map(call => call[1]), ['POST', 'GET']);
  assert.equal(chunks.find(c => c.type === 'data-flight-search').data.text, final.reply.text);
});
test('legacy browsers without AbortSignal.any/timeout still build and abort merged signals', async () => {
  const LegacyAbortSignal = function AbortSignal() { throw new TypeError('Illegal constructor'); };
  LegacyAbortSignal.prototype = Object.getPrototypeOf(new AbortController().signal);
  const legacy = compileModule('../src/api/abort-signal.ts', { ...baseGlobals, AbortSignal: LegacyAbortSignal, require: () => ({}) });
  assert.equal(LegacyAbortSignal.any, undefined);
  assert.equal(LegacyAbortSignal.timeout, undefined);
  const controller = new AbortController();
  const merged = legacy.anyAbortSignal(controller.signal, legacy.timeoutAbortSignal(60_000));
  assert.equal(merged.aborted, false);
  controller.abort(new Error('stop'));
  assert.equal(merged.aborted, true);
  assert.equal(merged.reason.message, 'stop');
  const timed = legacy.anyAbortSignal(legacy.timeoutAbortSignal(10));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(timed.aborted, true);
});
