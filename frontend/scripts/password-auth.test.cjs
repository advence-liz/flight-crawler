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
  } }).outputText, { module, exports: module.exports, AbortSignal, fetch, Error, URL,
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
test('one-time recovery-code view is selectable and never persists recovery secrets in browser storage', () => {
  const React = frontend('react');
  const { renderToStaticMarkup } = frontend('react-dom/server');
  const { RecoveryCodeList } = load('../src/components/RecoveryCodes.tsx');
  const code = '01234567-89ABCDEF-01234567-89ABCDEF';
  const html = renderToStaticMarkup(React.createElement(RecoveryCodeList, { codes: [code], onDone: () => {} }));
  assert.match(html, /仅显示这一次/); assert.match(html, /aria-label="账号恢复码"/); assert.match(html, /readonly=""/); assert.match(html, /01234567/);
  for (const file of ['../src/components/RecoveryCodes.tsx', '../src/components/PasswordAuth.tsx']) assert.doesNotMatch(readFileSync(resolve(__dirname, file), 'utf8'), /localStorage|sessionStorage|indexedDB|dangerouslySetInnerHTML/);
});
