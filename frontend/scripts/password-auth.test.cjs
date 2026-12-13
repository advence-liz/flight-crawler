/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires -- Node auth contract harness. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const frontend = createRequire(resolve(__dirname, '../package.json'));
const ts = frontend('typescript');
function load(relative, fetch, overrides = {}) {
  const module = { exports: {} };
  runInNewContext(ts.transpileModule(readFileSync(resolve(__dirname, relative), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText, { module, exports: module.exports, AbortSignal, AbortController, fetch, Error, URL, URLSearchParams, location: { search: '' },
    require: name => overrides[name] ?? (name.endsWith('.module.css') ? {} : frontend(name)) });
  return module.exports;
}
test('password and recovery requests use same-origin bodies, never secrets in URLs or JS session tokens', async () => {
  const calls = [];
  const api = load('../src/api/site-auth.ts', async (url, options) => { calls.push([url, options]); return Response.json({ ok: true, recoveryCodes: [] }); });
  await api.signUpPassword('person@example.test', 'fixture-password-long', 'Flight User');
  await api.signInPassword('person@example.test', 'fixture-password-long');
  await api.rotateRecoveryCodes('fixture-password-long');
  await api.resetPasswordWithCode('person@example.test', 'fixture-recovery', 'fixture-new-password');
  await api.beginPasswordGithubRecovery('person@example.test');
  await api.completePasswordGithubRecovery('fixture-new-password');
  await api.getPasswordRecoveryProof();
  assert.deepEqual(calls.map(([url]) => url), ['/api/auth/sign-up/email', '/api/auth/sign-in/email', '/api/auth/password/recovery-codes', '/api/auth/password/reset', '/api/auth/password/github', '/api/auth/password/github/complete', '/api/auth/password/proof']);
  for (const [url, options] of calls) {
    assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store');
    assert.doesNotMatch(url, /person|password-long|fixture-recovery|fixture-new-password/);
    assert.equal(options.headers?.Authorization, undefined);
  }
  assert.equal(JSON.parse(calls[0][1].body).password, 'fixture-password-long');
  assert.equal(JSON.parse(calls[3][1].body).newPassword, 'fixture-new-password');
  assert.equal(calls[6][1].method, 'GET');
});
test('password UI initially uses password fields and discloses unverified signup and explicit recovery', () => {
  const React = frontend('react');
  const { renderToStaticMarkup } = frontend('react-dom/server');
  const PasswordAuth = load('../src/components/PasswordAuth.tsx', undefined, { '@/api/site-auth': {} }).default;
  const html = renderToStaticMarkup(React.createElement(PasswordAuth, { github: true, onAuthenticated: async () => {}, onCodes: () => {}, onReset: () => {} }));
  assert.match(html, /type="password"/); assert.match(html, /maxLength="128"|maxlength="128"/);
  assert.match(html, /autocomplete="current-password"/i); assert.match(html, /注册账号/); assert.match(html, /找回密码/);
  assert.match(html, /邮箱仅作为登录标识/); assert.match(html, /不会自动关联同邮箱/);
});
test('account offers GitHub first, recommended, with collapsed password alternative', () => {
  const React = frontend('react');
  const { renderToStaticMarkup } = frontend('react-dom/server');
  const Account = load('../src/pages/Account.tsx', undefined, {
    '@/api/site-auth': {},
    '@/hooks/useSiteSession': { useAccountPage: () => ({ accountSession: { session: { status: 'guest' }, options: { github: true, password: true }, refresh: async () => {} } }) },
    '@/components/PasswordAuth': { __esModule: true, default: () => React.createElement('div', null, 'PASSWORD_PANEL') },
    '@/components/RecoveryCodes': { __esModule: true, default: () => null },
    'react-router-dom': { Link: ({ children }) => React.createElement('a', null, children) },
  }).default;
  const html = renderToStaticMarkup(React.createElement(Account));
  assert.match(html, /推荐/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /id="password-login"[^>]*hidden=""|hidden=""[^>]*id="password-login"/);
  assert.ok(html.indexOf('使用 GitHub 登录') < html.indexOf('PASSWORD_PANEL'));
});

test('inactive password forms are disabled without discarding their component', () => {
  const React = frontend('react');
  const { renderToStaticMarkup } = frontend('react-dom/server');
  const PasswordAuth = load('../src/components/PasswordAuth.tsx', undefined, { '@/api/site-auth': {} }).default;
  const html = renderToStaticMarkup(React.createElement(PasswordAuth, { active: false, github: true, onAuthenticated: async () => {}, onCodes: () => {}, onReset: () => {} }));
  assert.match(html, /type="password"[^>]*disabled=""|disabled=""[^>]*type="password"/);
});

function sessionHarness() {
  const slots = [], effects = [], calls = [];
  let cursor = 0;
  const hooks = {
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useCallback(callback) { const index = cursor++; return slots[index] ??= callback; },
    useEffect(effect) { const index = cursor++; if (!(index in slots)) { slots[index] = true; effects.push(effect); } },
  };
  const api = load('../src/api/site-auth.ts');
  const pending = kind => signal => new Promise((resolve, reject) => calls.push({ kind, signal, resolve, reject }));
  const hook = load('../src/hooks/useSiteSession.ts', undefined, { react: hooks, 'react-router-dom': {}, '@/api/site-auth': { ...api, getSiteAccount: pending('account'), getLoginOptions: pending('options') } }).useSiteSession;
  const render = () => { cursor = 0; return hook(); };
  render();
  return { render, calls, mount: () => effects.map(effect => effect()), error: status => new api.SiteRequestError(status, 'fixture') };
}
const settle = (calls, status = 401, error) => {
  calls.find(call => call.kind === 'options').resolve({ github: true });
  const account = calls.find(call => call.kind === 'account');
  if (status === 200) account.resolve({ email: 'fixture@example.test' });
  else account.reject(error(status));
};
test('concurrent session refresh shares one bounded in-flight request pair, not a cached auth result', async () => {
  const h = sessionHarness();
  const first = h.render().refresh(); const second = h.render().refresh();
  assert.equal(first, second); assert.equal(h.calls.length, 2);
  assert.ok(h.calls.every(call => call.signal instanceof AbortSignal));
  settle(h.calls, 401, h.error); await first;
  assert.equal(h.render().session.status, 'guest');
  const next = h.render().refresh(); assert.equal(h.calls.length, 4);
  settle(h.calls.slice(2), 200, h.error); await next;
  assert.equal(h.render().session.status, 'member');
});
test('logout aborts old account/options and stale results cannot replace guest or a newer account', async () => {
  const h = sessionHarness(); const old = h.render().refresh();
  h.render().clearSession();
  assert.ok(h.calls.every(call => call.signal?.aborted));
  assert.equal(h.render().session.status, 'guest');
  const next = h.render().refresh();
  h.calls[2].resolve({ github: false });
  h.calls[3].resolve({ email: 'new-account@example.test' }); await next;
  settle(h.calls.slice(0, 2), 200, h.error); await old;
  assert.equal(h.render().session.status, 'member');
  assert.equal(h.render().session.account.email, 'new-account@example.test');
  assert.equal(h.render().options.github, false);
});
test('unmount aborts requests; strict-mode remount can refresh and old results cannot write back', async () => {
  const h = sessionHarness(); const [cleanup] = h.mount(); const old = h.render().refresh();
  cleanup(); assert.ok(h.calls.every(call => call.signal?.aborted));
  h.mount(); const next = h.render().refresh();
  settle(h.calls.slice(2), 200, h.error); await next;
  settle(h.calls.slice(0, 2), 401, h.error); await old;
  assert.equal(h.render().session.status, 'member');
});
test('session refresh distinguishes guest, blocked and unavailable rather than treating failures as logout', async () => {
  const h = sessionHarness();
  for (const [status, expected] of [[401, 'guest'], [403, 'blocked'], [503, 'unavailable']]) {
    const offset = h.calls.length; const request = h.render().refresh();
    settle(h.calls.slice(offset), status, h.error); await request;
    assert.equal(h.render().session.status, expected);
  }
  const offset = h.calls.length; const request = h.render().refresh();
  settle(h.calls.slice(offset), 0, () => new TypeError('network down')); await request;
  assert.equal(h.render().session.status, 'unavailable');
});
test('account and login options forward caller abort signals through same-origin fetch', async () => {
  const calls = []; const controller = new AbortController();
  const api = load('../src/api/site-auth.ts', async (url, options) => { calls.push(options); return Response.json({}); });
  await api.getSiteAccount(controller.signal); await api.getLoginOptions(controller.signal);
  controller.abort();
  assert.ok(calls.every(call => call.signal.aborted));
});

test('one-time recovery-code view is selectable and never persists recovery secrets in browser storage', () => {
  const React = frontend('react');
  const { renderToStaticMarkup } = frontend('react-dom/server');
  const { RecoveryCodeList } = load('../src/components/RecoveryCodes.tsx');
  const code = '01234567-89ABCDEF-01234567-89ABCDEF';
  const html = renderToStaticMarkup(React.createElement(RecoveryCodeList, { codes: [code], onDone: () => {} }));
  assert.match(html, /仅显示这一次/); assert.match(html, /aria-label="账号恢复码"/); assert.match(html, /readonly=""/); assert.match(html, /01234567/);
  for (const file of ['../src/components/RecoveryCodes.tsx', '../src/components/PasswordAuth.tsx']) assert.doesNotMatch(readFileSync(resolve(__dirname, file), 'utf8'), /localStorage|sessionStorage|indexedDB|dangerouslySetInnerHTML/);
});
