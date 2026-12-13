const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const root = resolve(__dirname, '../..');
test('expired conversations remain readable as metadata but cannot be automatically resumed or sent', () => {
  const api = readFileSync(resolve(root, 'frontend/src/api/site-auth.ts'), 'utf8');
  const ui = readFileSync(resolve(root, 'frontend/src/components/TripAgent.tsx'), 'utf8');
  assert.match(api, /expired\?: boolean/);
  assert.match(ui, /item\.archived \|\| item\.expired/);
  assert.match(ui, /disabled=\{[^}]*session\?\.expired/);
  assert.match(ui, /完整聊天记录保留 90 天/);
  assert.match(ui, /已保存行程仍可查看/);
});
