/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires -- Node regression harness. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const frontend = createRequire(resolve(__dirname, '../package.json'));
const ts = frontend('typescript');
const compiled = { exports: {} };
runInNewContext(ts.transpileModule(readFileSync(resolve(__dirname, '../src/api/trip-chat-transport.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { module: compiled, exports: compiled.exports, require: () => ({}),
  ReadableStream, TextDecoder, AbortSignal, fetch, Error, JSON, setTimeout, clearTimeout });
const { createTripChatTransport, tripMessageText } = compiled.exports;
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
