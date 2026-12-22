import { resolveTripChatPrompt, TRIP_CHAT_TEMPLATE } from './trip-chat-prompt';

const vars = { beijing_date: '2026-12-01', previous_criteria: '{"origin":"{{beijing_date}}"}' };

it('compiles the published template locally and reports its exact version', async () => {
  const get = jest.fn().mockResolvedValue({ prompt: TRIP_CHAT_TEMPLATE, version: 4 });
  const result = await resolveTripChatPrompt(vars, get);
  expect(get).toHaveBeenCalledWith();
  expect(result.reference).toEqual({ name: 'trip-chat-system', version: 4 });
  expect(result.text).toContain('北京时间 2026-12-01');
  expect(result.text).toContain(vars.previous_criteria);
});

it.each([
  ['2026-12-04', '2026-12-12', '2026-12-13', '2026-12-19', '2026-12-20'],
  ['2026-12-27', '2027-01-02', '2027-01-03', '2027-01-09', '2027-01-10'],
])('adds identical weekend anchors to built-in and managed prompts (%s)', async (date, saturday, sunday, laterSaturday, laterSunday) => {
  const variables = { ...vars, beijing_date: date };
  const local = await resolveTripChatPrompt(variables);
  const remote = await resolveTripChatPrompt(variables, async () => ({
    prompt: '今天 {{beijing_date}}。上次 {{previous_criteria}}。', version: 4,
  }));
  for (const result of [local, remote]) {
    expect(result.text).toContain(`下周末＝${saturday}（周六）至 ${sunday}（周日）`);
    expect(result.text).toContain(`下下周末＝${laterSaturday}（周六）至 ${laterSunday}（周日）`);
    expect(result.text).toContain('周五只有明确提到才纳入');
    expect(result.text).toContain('未提周五的「周末」按 departureWeekday=6、arrivalWeekday=0');
    expect(result.text).toContain('不知道出发地时只问出发地，不复述日期');
    expect(result.text).toContain('只回复「你想从哪座城市或哪个机场出发？」');
    expect(result.text).toContain('周五下班后走、周日晚上十点前回来，是每个候选周末的时段限制，不是指定某一周');
    expect(result.text).toContain('不问是哪一周');
    expect(result.text).toContain('先给可用内容，不把确认偏好作为查航班的前置步骤');
    expect(result.text).toContain('endDate 与 startDate 的日差不超过 41 天');
    expect(result.text).toContain('不要把 42 天上限或两周默认窗口当成用户日期');
    expect(result.text).toContain('多步 tool-calling loop');
    expect(result.text).toContain('最多 10 轮');
    expect(result.text).toContain('get_weather');
    expect(result.text).toContain('每一次 search_round_trips 返回新的一批候选后');
    expect(result.text).toContain('excludeDestinations');
    expect(result.text).toContain('unverifiedConstraints');
    expect(result.text).toContain('不是已满足全部要求的推荐');
    expect(result.text).toContain('update_trip_requirements');
    expect(result.text).toContain('优先于上文冲突的确认要求');
  }
  expect(remote.reference?.version).toBe(4);
});

it.each([
  ['2026-12-04', '2026-12-05', '2026-12-06'],
  ['2026-12-31', '2027-01-01', '2027-01-02'],
])('anchors explicit relative date ranges in Beijing time (%s)', async (date, tomorrow, dayAfterTomorrow) => {
  const { text } = await resolveTripChatPrompt({ ...vars, beijing_date: date });
  expect(text).toContain(`明天＝${tomorrow}，后天＝${dayAfterTomorrow}`);
  expect(text).toContain('「明天到后天」「明后天往返」是明确的两日范围');
});

it('falls back without attributing a remote version when fetch fails or variables are missing', async () => {
  const local = await resolveTripChatPrompt(vars);
  expect(local.reference).toBeUndefined();
  await expect(resolveTripChatPrompt(vars, async () => { throw new Error('unavailable'); })).resolves.toEqual(local);
  await expect(resolveTripChatPrompt(vars, async () => ({ prompt: '今天 {{beijing_date}}', version: 5 }))).resolves.toEqual(local);
  await expect(resolveTripChatPrompt(vars, async () => ({ prompt: `${TRIP_CHAT_TEMPLATE} {{unbound}}`, version: 6 }))).resolves.toEqual(local);
});
