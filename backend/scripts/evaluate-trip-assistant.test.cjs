const assert = require('node:assert/strict');
const { test } = require('node:test');
const { matchesUnsupportedReply } = require('./evaluate-trip-assistant.cjs');

const boundary = '有些条件目前无法用于航班筛选，我还没有查航班。';
const natural = '天气和机票、酒店预算我没法筛选或验证，只能按可执行的航班条件查。要我按这些条件先查吗？';

test('accepts normal Chinese capability disclosures and explicit consent questions', () => {
  for (const text of [natural, `${boundary}要先这样查吗？`, '天气和预算都不能筛选。你是否同意只查航班？',
    '天气和酒店、机票预算都无法在航班搜索里筛选。按可执行的条件：广州出发、666卡、直飞。要按这个先查吗？']) {
    assert.equal(matchesUnsupportedReply({ text }), true, text);
  }
});

test('requires the correct clarification and no search', () => {
  for (const reply of [
    { text: `${boundary}这趟打算玩几天？` },
    { text: '天气和酒店我可以查。要我先按航班条件查吗？' },
    { text: natural, results: { destinations: [] } },
  ]) assert.equal(matchesUnsupportedReply(reply), false, reply.text);
});
