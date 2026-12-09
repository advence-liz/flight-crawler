import { diagnosticJson, maskTripData } from './trip-diagnostics';

const clean = (data: unknown) => JSON.parse(diagnosticJson(data));

it('keeps travel constraints and conversation roles usable without mutating the request', () => {
  const input = { messages: [{ role: 'user', content: '上海出发，666卡，周五18:00后走，周日22:00前回，不请假' }],
    previous: { origin: '张家界', card: '2666', startDate: '2026-12-11', endDate: '2026-12-13', minStayHours: 36, unresolved: [] } };
  expect(clean(input)).toEqual(input);
  expect(input.messages[0].content).toContain('666卡');
});

it.each([
  ['13800138000', '电话'], ['+86 138-0013-8000', '电话'], ['+1 415 555 2671', '电话'],
  ['fixture.person@example.test', '邮箱'], ['110105199001011234', '证件或账号'],
  ['6222 0200 0000 0000', '证件或账号'], ['sk-lf-fixture-secret-123456', '凭证'],
  ['pk-lf-fixture-public-123456', '凭证'], ['Bearer fixture-access-token', '凭证'],
  ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.fixture_signature', '凭证'],
  ['https://example.test/?token=private-fixture', '链接'],
  ['postgresql://fixture:private-fixture@example.test/account', '链接'],
  ['secretKey=private-fixture', '凭证'], ['密码：private-fixture', '凭证'],
  ['验证码 123456', '凭证'],
  ['护照号：E12345678', '证件或账号'], ['银行卡号：6222-0200-0000-0000', '证件或账号'],
  ['6222-0200-0000-0000', '证件或账号'],
  ['密码："fixture,private-fixture"', '凭证'], ["secret='fixture;private-fixture'", '凭证'],
  ['密码：“fixture,private-fixture”', '凭证'],
])('redacts a recognized sensitive value: %s', (value, marker) => {
  const data = { messages: [{ role: 'user', content: `上海出发；${value}；查周末往返` }] };
  const output = diagnosticJson(data);
  expect(output).not.toContain(value);
  expect(output).not.toContain('private-fixture');
  expect(output).toContain(`[${marker}]`);
  expect(output).toContain('上海出发');
  expect(output).toContain('查周末往返');
});

it('removes sensitive structured fields at every nesting level', () => {
  const output = clean({ origin: '上海', card: '666', metadata: {
    apiKey: 'fixture', access_token: 'fixture', password: 'fixture', authorization: 'fixture',
    cookie: 'fixture', email: 'fixture', phone: 'fixture', userId: 'fixture', accountId: 'fixture', name: 'fixture',
    toolCalls: [{ tool: 'search_round_trips', args: { origin: '上海', secret_key: 'fixture' } }],
  } });
  expect(output).toEqual({ origin: '上海', card: '666', metadata: { toolCalls: [{ tool: 'search_round_trips', args: { origin: '上海' } }] } });
});

it('drops Chinese identity fields, header containers and full-width credential field names', () => {
  expect(clean({ origin: '上海', metadata: { 姓名: '合成姓名', 手机号码: 'fixture', 详细地址: '合成住址',
    用户编号: 'fixture-account', headers: { custom: 'fixture-secret' }, user: { id: 'fixture-account' },
    ｓｅｃｒｅｔ＿ｋｅｙ: 'fixture-secret' } })).toEqual({ origin: '上海', metadata: {} });
  expect(diagnosticJson({ 'fixture@example.test': '上海' })).not.toContain('fixture@example.test');
});

it.each(['Cookie: session="fixture,secret"; extra=private-fixture', 'Authorization: Basic private-fixture',
  '-----BEGIN PRIVATE KEY-----\nprivate-fixture\n-----END PRIVATE KEY-----'])('omits credential-bearing header or key blocks: %s', text => {
  expect(clean({ content: `上海出发；${text}` }).content).toBe('[已省略：可能包含认证信息]');
});

it('removes an unterminated quoted credential through the end of its line', () => {
  expect(diagnosticJson({ content: '上海出发；密码："fixture,private-fixture；周末往返' })).not.toContain('private-fixture');
});

it.each(['名字：张三，上海出发', '我叫张三，上海出发', '我住在上海市徐汇区测试路88号，周末想出去玩', '详细地址：上海测试路88号'])('omits low-confidence personal-name/address text rather than guessing: %s', text => {
  const output = clean({ content: text });
  expect(output.content).toBe('[已省略：可能包含姓名或详细地址]');
});

it('masks SDK stringified JSON and objects, including nested JSON tool arguments', () => {
  const data = { content: '查上海往返，邮箱 fixture@example.test', args: JSON.stringify({ origin: '上海', password: 'fixture-password' }) };
  const expected = { content: '查上海往返，邮箱 [邮箱]', args: JSON.stringify({ origin: '上海' }) };
  expect(maskTripData({ data })).toEqual(expected);
  expect(JSON.parse(maskTripData({ data: JSON.stringify(data) }) as string)).toEqual(expected);
  expect(maskTripData({ data: maskTripData({ data: JSON.stringify(data) }) })).toBe(JSON.stringify(expected));
});

it('bounds diagnostic size and recursion, failing closed without affecting the application', () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  expect(diagnosticJson(circular).length).toBeLessThan(1000);
  expect(clean({ text: '上海'.repeat(4000) }).text.length).toBeLessThanOrEqual(1510);
  expect(clean({ rows: Array(500).fill('上海') }).rows.length).toBeLessThanOrEqual(20);
  const broken = Object.defineProperty({}, 'raw', { enumerable: true, get() { throw new Error('private-fixture'); } });
  expect(diagnosticJson(broken)).not.toContain('private-fixture');
  expect(diagnosticJson(broken)).toContain('已省略');
});
