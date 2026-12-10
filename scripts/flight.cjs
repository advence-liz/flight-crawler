#!/usr/bin/env node
const { parseArgs } = require('node:util');
const { randomUUID } = require('node:crypto');

const MAX_INPUT = 64 * 1024;
const MAX_RESPONSE = 2 * 1024 * 1024;
const commands = ['account', 'flights', 'sessions list', 'sessions show ID', 'sessions resume ID', 'sessions update ID', 'sessions new', 'chat send', 'plans list ID', 'plans save ID', 'plans update SESSION_ID PLAN_ID', 'request METHOD /path', 'login COMMAND'];
const sensitive = /(?:token|secret|password|cookie|authorization|credential|api[_-]?key)/i;
class CliError extends Error {
  constructor(code, message, exit = 2, status) { super(message); Object.assign(this, { code, exit, status }); }
}
function invalid(message = 'Invalid command, flags or JSON input; use help.') { throw new CliError('invalid_input', message); }
function parseOrigin(value) {
  let url;
  try { url = new URL(value); } catch { invalid('An explicit canonical --origin is required.'); }
  const loopback = ['127.0.0.1', 'localhost'].includes(url.hostname);
  if (value !== url.origin || url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) invalid('Use an HTTPS origin, or HTTP localhost/127.0.0.1 for local development.');
  return { value: url.origin, loopback };
}
function safePath(value) {
  if (typeof value !== 'string' || !/^\/[A-Za-z0-9/_-]+$/.test(value) || value.includes('//')) invalid('Use a relative API path without query, fragments or encodings.');
  const path = value.startsWith('/api/') ? value.slice(4) : value;
  if (path === '/api' || /\/(?:auth|tokens?|credentials?)(?:\/|$)/i.test(path)) invalid('Authentication and credential endpoints are not available through request.');
  return path;
}
function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Input must be a JSON object.');
  return value;
}
function strict(value, keys) { if (Object.keys(value).some(key => !keys.includes(key))) invalid(); }
function uuid(value) { if (typeof value !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)) invalid('A valid session ID is required.'); return value; }
function boundedText(value, max, empty = false) { return typeof value === 'string' && value.length <= max && (empty || value.trim().length > 0); }
function query(input, forced = {}) {
  const result = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...input, ...forced })) {
    if (sensitive.test(key) || !['string', 'number', 'boolean'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) invalid('Query input must contain only non-sensitive scalar fields.');
    if (key in forced && key in input && input[key] !== forced[key]) invalid();
    result.set(key, String(value));
  }
  return result;
}
function operation(positionals, body) {
  const [group, action, id, plan] = positionals;
  if (group === 'request') {
    if (positionals.length !== 3 || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(action)) invalid();
    return { method: action, path: safePath(id), body };
  }
  if (group === 'account' || group === 'flights') {
    if (positionals.length !== 1) invalid();
    return { method: 'GET', path: group === 'account' ? '/account' : '/flights', body, authenticated: group === 'account' };
  }
  if (group === 'sessions') {
    if (action === 'list' && positionals.length === 2) return { method: 'GET', path: '/routes/ai-trip/conversations', body, authenticated: true };
    if (action === 'new' && positionals.length === 2) {
      if (Object.keys(body).length) invalid();
      return { method: 'DELETE', path: '/routes/ai-trip/conversation', body: undefined, authenticated: true, detach: true };
    }
    if (positionals.length !== 3) invalid();
    uuid(id);
    if (action === 'show') return { method: 'GET', path: '/routes/ai-trip/conversation', body, forced: { sessionId: id }, authenticated: true };
    if (action === 'resume') {
      if (Object.keys(body).length) invalid();
      return { method: 'POST', path: `/routes/ai-trip/conversations/${id}/resume`, body, authenticated: true };
    }
    if (action === 'update') {
      strict(body, ['title', 'group', 'archived']);
      if (!Object.keys(body).length || ('title' in body && !boundedText(body.title, 80)) || ('group' in body && !boundedText(body.group, 40, true)) || ('archived' in body && typeof body.archived !== 'boolean')) invalid();
      return { method: 'PATCH', path: `/routes/ai-trip/conversations/${id}`, body, authenticated: true };
    }
  }
  if (group === 'chat' && action === 'send' && positionals.length === 2) {
    strict(body, ['id', 'text', 'sessionId']);
    if (!boundedText(body.text, 500) || (body.id !== undefined && (typeof body.id !== 'string' || !/^[\w-]{1,64}$/.test(body.id)))) invalid();
    if (body.sessionId != null) uuid(body.sessionId);
    return { method: 'POST', path: '/routes/ai-trip/conversation', body: { ...body, id: body.id ?? randomUUID(), sessionId: body.sessionId ?? null }, authenticated: true };
  }
  if (group === 'plans' && ['list', 'save', 'update'].includes(action)) {
    if (positionals.length !== (action === 'update' ? 4 : 3)) invalid();
    const path = `/routes/ai-trip/conversations/${uuid(id)}/plans`;
    if (action === 'list') return { method: 'GET', path, body, authenticated: true };
    if (action === 'save') {
      strict(body, ['messageId', 'city']);
      if (typeof body.messageId !== 'string' || !/^[\w-]{1,64}$/.test(body.messageId) || !boundedText(body.city, 100)) invalid();
      return { method: 'POST', path, body, authenticated: true };
    }
    strict(body, ['revision', 'title', 'notes']);
    if (!/^[a-f0-9]{64}$/.test(plan) || !Number.isSafeInteger(body.revision) || body.revision <= 0 || (!('title' in body) && !('notes' in body)) || ('title' in body && !boundedText(body.title, 80)) || ('notes' in body && !boundedText(body.notes, 2000, true))) invalid();
    return { method: 'PATCH', path: `${path}/${plan}`, body, authenticated: true };
  }
  invalid();
}
function assertPermissions(op, values, origin) {
  const path = op.path.replace(/\/+$/, '').toLowerCase();
  const readOnly = op.method === 'GET' || (op.method === 'POST' && ['/routes/plan', '/routes/round-trip', '/routes/explore', '/routes/discover-transfer'].includes(path));
  const model = op.method === 'POST' && /^\/routes\/ai-trip\/(?:chat|conversation|plan|lab-chat|interpret)$/.test(path);
  if (!readOnly && !values['allow-write']) invalid('This operation requires --allow-write.');
  if (model && !values['allow-model']) invalid('Model calls additionally require --allow-model.');
  if (op.method === 'DELETE' && !op.detach && !values['allow-delete']) invalid('Deletion additionally requires --allow-delete.');
  if ((values['confirm-origin'] && values['confirm-origin'] !== origin.value) || (!readOnly && !origin.loopback && values['confirm-origin'] !== origin.value)) invalid('Remote writes require --confirm-origin matching --origin exactly.');
}
function abortable(task, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(task).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
async function readInput(stream, signal) {
  if (stream?.isTTY || stream === undefined || stream === null) return {};
  if (typeof stream === 'string' || Buffer.isBuffer(stream)) stream = [stream];
  const iterator = stream[Symbol.asyncIterator]?.() ?? stream[Symbol.iterator]?.();
  if (!iterator) invalid();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await abortable(iterator.next(), signal);
      if (done) break;
      const chunk = Buffer.from(value);
      length += chunk.length;
      if (length > MAX_INPUT) invalid('JSON input exceeds 64 KiB.');
      chunks.push(chunk);
    }
  } catch (error) { stream.destroy?.(); throw error; }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try { return object(JSON.parse(text)); } catch (error) { if (error instanceof CliError) throw error; invalid('Input is not valid JSON.'); }
}
async function readResponse(response, signal) {
  if (response.status === 204 || response.status === 205) return null;
  if (!/^application\/(?:[\w.-]+\+)?json(?:;|$)/i.test(response.headers.get('content-type') ?? '') || Number(response.headers.get('content-length')) > MAX_RESPONSE) throw new CliError('invalid_response', 'Expected a JSON API response no larger than 2 MiB.', 6);
  const reader = response.body?.getReader();
  if (!reader) throw new CliError('invalid_response', 'The API response was empty.', 6);
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      length += value.length;
      if (length > MAX_RESPONSE) throw new CliError('invalid_response', 'API response exceeds 2 MiB.', 6);
      chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new CliError('invalid_response', 'The API did not return valid JSON.', 6); }
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}
function subset(actual, expected) {
  if (expected === null || typeof expected !== 'object') return Object.is(actual, expected);
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual) !== Array.isArray(expected)) return false;
  return Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && subset(actual[key], value));
}
function scrub(value, token) {
  if (typeof value === 'string') return token ? value.split(token).join('[redacted]') : value;
  if (Array.isArray(value)) return value.map(item => scrub(item, token));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sensitive.test(key) && item !== null && typeof item !== 'boolean' ? '[redacted]' : scrub(item, token)]));
  return value;
}
async function run(args, io = {}) {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const fetch = io.fetch ?? globalThis.fetch;
  let timer, signal, authorization, failure, token;
  let exit = 0;
  let output;
  const controller = new AbortController();
  try {
    let parsed;
    try {
      parsed = parseArgs({ args, allowPositionals: true, options: {
        origin: { type: 'string' }, help: { type: 'boolean', short: 'h' }, 'allow-write': { type: 'boolean' },
        'allow-model': { type: 'boolean' }, 'allow-delete': { type: 'boolean' }, 'confirm-origin': { type: 'string' },
        'expect-status': { type: 'string' }, 'expect-json': { type: 'string' }, 'timeout-ms': { type: 'string' },
      } });
    } catch { invalid(); }
    const { values, positionals } = parsed;
    if (values.help || (positionals.length === 1 && positionals[0] === 'help')) {
      output = { ok: true, commands, usage: 'flight --origin ORIGIN [login] COMMAND; JSON body/query on stdin',
        flags: ['--allow-write', '--allow-model', '--allow-delete', '--confirm-origin ORIGIN', '--expect-status N', '--expect-json JSON', '--timeout-ms N'],
        credentials: 'FLIGHT_CLI_TOKEN environment only, or an in-memory browser login; never written to disk',
        exitCodes: { success: 0, invalidInput: 2, unauthorized: 3, httpFailure: 4, assertion: 5, transport: 6, cancelled: 130 } };
    } else {
      const origin = parseOrigin(values.origin);
      const timeout = values['timeout-ms'] === undefined ? 65000 : Number(values['timeout-ms']);
      if (!Number.isInteger(timeout) || timeout < 100 || timeout > 120000) invalid('Timeout must be between 100 and 120000 ms.');
      const expectedStatus = values['expect-status'] === undefined ? undefined : Number(values['expect-status']);
      if (expectedStatus !== undefined && (!/^\d{3}$/.test(values['expect-status']) || expectedStatus < 100 || expectedStatus > 599)) invalid();
      let expected;
      if (values['expect-json'] !== undefined) {
        if (Buffer.byteLength(values['expect-json']) > MAX_INPUT) invalid();
        try { expected = JSON.parse(values['expect-json']); } catch { invalid('Expected JSON assertion must be valid JSON, not executable code.'); }
      }
      timer = setTimeout(() => controller.abort(), timeout);
      signal = io.signal ? AbortSignal.any([controller.signal, io.signal]) : controller.signal;
      signal.throwIfAborted();
      const login = positionals[0] === 'login';
      const body = await readInput(io.stdin ?? process.stdin, signal);
      const op = operation(login ? positionals.slice(1) : positionals, body);
      assertPermissions(op, values, origin);
      const search = op.method === 'GET' ? query(op.body, op.forced) : new URLSearchParams();
      token = env.FLIGHT_CLI_TOKEN;
      if (login) {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), 600000);
        authorization = await abortable((io.login ?? require('./flight-login.cjs').login)(origin.value, { ...io, env, fetch, stdin: io.stdin ?? process.stdin, stdout, stderr, signal }), signal);
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), timeout);
        token = authorization?.token;
      }
      if (token !== undefined && (typeof token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(token))) throw new CliError('invalid_credential', 'Invalid CLI credential.', 3);
      if ((op.authenticated || login) && !token) throw new CliError('login_required', 'Use browser login or inject FLIGHT_CLI_TOKEN through the process environment.', 3);
      const url = `${origin.value}/api${op.path}${search.size ? `?${search}` : ''}`;
      const response = await abortable(fetch(url, { method: op.method, redirect: 'manual', signal,
        headers: { accept: 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...(op.method !== 'GET' && op.body !== undefined && { 'content-type': 'application/json' }) },
        ...(op.method !== 'GET' && op.body !== undefined && { body: JSON.stringify(op.body) }),
      }), signal);
      if (response.status >= 300 && response.status <= 399) {
        void response.body?.cancel().catch(() => {});
        throw new CliError('redirect_rejected', 'API redirects are not followed.', 6);
      }
      if (expectedStatus !== undefined && response.status !== expectedStatus) throw new CliError('assertion_failed', 'HTTP status assertion failed.', 5, response.status);
      if (expectedStatus === undefined && !response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new CliError(response.status === 401 || response.status === 403 ? 'access_denied' : 'http_error', 'The API rejected the request.', response.status === 401 || response.status === 403 ? 3 : 4, response.status);
      }
      const data = await readResponse(response, signal);
      if (values['expect-json'] !== undefined && !subset(data, expected)) throw new CliError('assertion_failed', 'JSON subset assertion failed.', 5, response.status);
      output = { ok: true, status: response.status, data: scrub(data, token) };
    }
  } catch (error) {
    failure = error instanceof CliError ? error : io.signal?.aborted ? new CliError('cancelled', 'Operation cancelled.', 130) : controller.signal.aborted ? new CliError('timeout', 'Operation timed out; no request was retried.', 6) : new CliError('transport_error', 'Request or authorization failed; no request was retried.', 6);
    exit = failure.exit;
  } finally {
    clearTimeout(timer);
    if (authorization?.revoke) {
      const cleanup = new AbortController();
      const cleanupTimer = setTimeout(() => cleanup.abort(), 5000);
      try { await abortable(authorization.revoke(cleanup.signal), cleanup.signal); }
      catch {
        failure ??= new CliError('revocation_failed', 'The temporary credential could not be revoked and may remain active until expiry.', 6);
        failure.revocationFailed = true;
        exit = failure.exit;
      } finally { clearTimeout(cleanupTimer); }
    }
  }
  if (failure) stderr.write(`${JSON.stringify({ ok: false, error: { code: failure.code, message: failure.message, ...(failure.status && { status: failure.status }), ...(failure.revocationFailed && { revocationFailed: true }) } })}\n`);
  else stdout.write(`${JSON.stringify(output)}\n`);
  return exit;
}

module.exports = { run };
if (require.main === module) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, cancel);
  void run(process.argv.slice(2), { signal: controller.signal }).then(code => { process.exitCode = code; }).finally(() => {
    for (const signal of ['SIGINT', 'SIGTERM']) process.removeListener(signal, cancel);
  });
}
