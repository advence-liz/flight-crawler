/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires -- Node component regression harness. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const frontend = createRequire(resolve(__dirname, '../package.json'));
const React = frontend('react');
const { renderToStaticMarkup } = frontend('react-dom/server');
const ts = frontend('typescript');
function load(file) {
  const compiled = { exports: {} };
  runInNewContext(ts.transpileModule(readFileSync(resolve(__dirname, file), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText, { module: compiled, exports: compiled.exports, URL, require: name => name.endsWith('.module.css') ? new Proxy({}, { get: (_, key) => String(key) }) : frontend(name) });
  return compiled.exports;
}
test('renders safe Markdown headings, emphasis, lists, code and internally scrollable tables', () => {
  const Markdown = load('../src/components/TripMarkdown.tsx').default;
  const html = renderToStaticMarkup(React.createElement(Markdown, { text: '# 推荐\n\n- **直飞**\n- 往返\n\n```txt\n<script>literal code</script>\n```\n\n| 日期 | 方案 |\n| --- | --- |\n| 周末 | 直飞 |' }));
  assert.match(html, /<h3>推荐<\/h3>/); assert.match(html, /<strong>直飞<\/strong>/); assert.match(html, /<ul>/);
  assert.match(html, /&lt;script&gt;literal code&lt;\/script&gt;/); assert.match(html, /<table>/);
  assert.match(html, /aria-label="回答表格"/); assert.match(html, /tabindex="0"/);
});
test('never renders raw HTML, dangerous links or automatic external images', () => {
  const Markdown = load('../src/components/TripMarkdown.tsx').default;
  for (const text of ['[危险](javascript:alert%281%29)', '[危险](data:text/html;base64,abc)', '[危险](vbscript:alert)', '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '![图片](https://example.test/tracker.png)']) {
    const html = renderToStaticMarkup(React.createElement(Markdown, { text }));
    assert.doesNotMatch(html, /<script|<img|javascript:|vbscript:|href="data:|onerror=/i);
  }
  const safe = renderToStaticMarkup(React.createElement(Markdown, { text: '[说明](https://example.test/help)' }));
  assert.match(safe, /href="https:\/\/example.test\/help"/); assert.match(safe, /rel="noopener noreferrer"/);
});
test('links require explicit HTTP(S) without embedded credentials or protocol-relative redirects', () => {
  const Markdown = load('../src/components/TripMarkdown.tsx').default;
  for (const text of ['[链接](//example.test/help)', '[链接](https://name:fixture@example.test/help)', '[链接](/api/account/status)']) {
    const html = renderToStaticMarkup(React.createElement(Markdown, { text }));
    assert.doesNotMatch(html, /<a\b/);
  }
});
test('partial Markdown keeps text but never enables links before the final answer', () => {
  const Markdown = load('../src/components/TripMarkdown.tsx').default;
  const html = renderToStaticMarkup(React.createElement(Markdown, { text: '[说明](https://example.test/help)', partial: true }));
  assert.match(html, /说明/); assert.doesNotMatch(html, /<a\b/);
});
test('tool activity expands running/failed work and collapses completed work without claiming plan saved', () => {
  const Activity = load('../src/components/TripToolActivity.tsx').default;
  const steps = [{ id: '1', label: '查询航班快照', status: 'running' }];
  const running = renderToStaticMarkup(React.createElement(Activity, { steps }));
  assert.match(running, /<details[^>]*open=""/); assert.match(running, /正在执行/);
  const completed = renderToStaticMarkup(React.createElement(Activity, { steps: [{ ...steps[0], status: 'completed' }], complete: true }));
  assert.doesNotMatch(completed, /<details[^>]*open=/); assert.match(completed, /阶段结束/);
  assert.match(completed, /不代表行程已保存/); assert.doesNotMatch(completed, /行程已保存成功/);
  const failed = renderToStaticMarkup(React.createElement(Activity, { steps: [{ ...steps[0], status: 'failed' }] }));
  assert.match(failed, /<details[^>]*open=""/); assert.match(failed, /未完成/);
});
