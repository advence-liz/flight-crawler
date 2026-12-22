/* eslint-env node */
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
test('collapsed privacy explanation distinguishes model context, saved preferences and retained history', () => {
  const source = readFileSync(resolve(__dirname, '../src/components/TripAgent.tsx'), 'utf8');
  const details = source.match(/<details className=\{styles\.privacyDetails\}[^>]*>[\s\S]*?<\/details>/)?.[0];
  assert.ok(details, 'keep the existing compact privacy disclosure');
  assert.doesNotMatch(details, /<details[^>]*\bopen\b/);
  for (const text of [
    '短期上下文最多保留最近 5 轮对话',
    '长回复在模型上下文中可能被截断，保留期限内的完整回复仍保留',
    '更早对话会滚动摘要，摘要有信息损失',
    '完整聊天记录保留 90 天，超期清理且暂不提供恢复',
    '跨会话旅行偏好需明确说“记住”或“忘记”',
    '“忘记”只移除未来默认使用的偏好，不会删除已有对话、历史或摘要中的副本',
    '新对话不会清除已保存的长期偏好',
    '观测开启时脱敏信息发送至 Langfuse Japan',
    '自动脱敏可能遗漏，请勿填写敏感信息',
  ]) assert.ok(details.includes(text), `missing privacy boundary: ${text}`);
  assert.doesNotMatch(details, /最近 10 条消息|彻底删除|完整隐私删除/);
});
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
test('tool timeline renders safe summaries and result outcomes', () => {
  const Activity = load('../src/components/TripToolActivity.tsx').default;
  const html = renderToStaticMarkup(React.createElement(Activity, { complete: true, steps: [
    { id: 'tool-t1', label: '查询航班快照', status: 'completed', detail: '找到 2 个候选：福州、哈尔滨', outcome: 'ok' },
    { id: 'tool-t2', label: '气象核验', status: 'completed', detail: '福州 · 不满足日期：2026-12-26', outcome: 'excluded' },
    { id: 'tool-t3', label: '核算请假日期', status: 'failed', detail: '日期范围或时间无效', outcome: 'error' },
    { id: 'tool-t4', label: '查询数据覆盖', status: 'completed', detail: '暂无航班快照覆盖', outcome: 'empty' },
  ] }));
  assert.match(html, /查询航班快照/); assert.match(html, /找到 2 个候选：福州、哈尔滨/);
  assert.match(html, /气象核验/); assert.match(html, /已排除/);
  assert.match(html, /核算请假日期/); assert.match(html, /未完成/);
  assert.match(html, /查询数据覆盖/); assert.match(html, /无结果/);
});

test('guest assistant discloses quota, temporary session and no durable personal memory', () => {
  const source = readFileSync(resolve(__dirname, '../src/components/GuestTripAgent.tsx'), 'utf8');
  for (const text of [
    '游客体验', '每天 {guestDailyMessages} 次体验', '不保存长期偏好，不提供跨设备历史',
    '游客模式每天最多', '临时对话绑定当前浏览器，不提供个人长期记忆',
  ]) assert.ok(source.includes(text), `missing guest disclosure: ${text}`);
  assert.doesNotMatch(source, /getTripConversationSessions|saveTripPlan|resetTripConversation|updateTripSession/);
});
