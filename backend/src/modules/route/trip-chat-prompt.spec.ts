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

it('falls back without attributing a remote version when fetch fails or variables are missing', async () => {
  const local = await resolveTripChatPrompt(vars);
  expect(local.reference).toBeUndefined();
  await expect(resolveTripChatPrompt(vars, async () => { throw new Error('unavailable'); })).resolves.toEqual(local);
  await expect(resolveTripChatPrompt(vars, async () => ({ prompt: '今天 {{beijing_date}}', version: 5 }))).resolves.toEqual(local);
  await expect(resolveTripChatPrompt(vars, async () => ({ prompt: `${TRIP_CHAT_TEMPLATE} {{unbound}}`, version: 6 }))).resolves.toEqual(local);
});
