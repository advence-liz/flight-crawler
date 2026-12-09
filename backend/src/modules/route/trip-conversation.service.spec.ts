import { randomUUID } from 'node:crypto';
import { TripAgentService } from './trip-agent.service';
import { TripConversationService } from './trip-conversation.service';

const database = process.env.TEST_TRIP_AI_DATABASE_URL;
const id = randomUUID();
const other = randomUUID();
const message = { id: 'turn-1', text: '查周末往返' };

function setup() {
  const criteria = { origin: '上海', card: '666' };
  const chat = jest.fn().mockResolvedValueOnce({ text: '找到长沙', criteria }).mockResolvedValue({ text: '已更新' });
  return { criteria, chat, service: new TripConversationService({ chat } as unknown as TripAgentService) };
}

it('restores completed turns by account, deduplicates, preserves criteria and clears only its thread', async () => {
  const { service, chat, criteria } = setup();
  const reserve = jest.fn().mockResolvedValue(undefined);
  try {
    await expect(service.send(id, { ...message, previous: criteria }, reserve)).rejects.toMatchObject({ status: 400 });
    const first = await service.send(id, message, reserve);
    await expect(service.send(id, message, reserve)).resolves.toEqual(first);
    expect(reserve).toHaveBeenCalledTimes(1);
    await expect(service.read(id)).resolves.toEqual({ turns: [first] });
    await expect(service.read(other)).resolves.toEqual({ turns: [] });
    const firstTrace = chat.mock.calls[0][1];
    expect(firstTrace).toEqual({ sessionId: expect.stringMatching(/^[a-f0-9-]{36}$/), turn: 1 });
    await service.send(id, { id: 'turn-2', text: '返程晚一点' }, reserve);
    expect(chat).toHaveBeenLastCalledWith({ previous: criteria, messages: [
      { role: 'user', content: message.text }, { role: 'assistant', content: '找到长沙' }, { role: 'user', content: '返程晚一点' },
    ] }, { ...firstTrace, turn: 2 });
    await service.send(other, message, reserve);
    expect(chat.mock.calls[2][1].sessionId).not.toBe(firstTrace.sessionId);
    await service.reset(id);
    await expect(service.read(id)).resolves.toEqual({ turns: [] });
    await expect(service.read(other)).resolves.toMatchObject({ turns: [{ message }] });
    await service.send(id, message, reserve);
    expect(chat).toHaveBeenLastCalledWith({ previous: undefined, messages: [{ role: 'user', content: message.text }] }, { sessionId: expect.any(String), turn: 1 });
    expect(chat.mock.calls[3][1].sessionId).not.toBe(firstTrace.sessionId);
  } finally {
    await service.onModuleDestroy();
  }
});

it('retains unchecked requirements beyond the model message window, then clears them explicitly', async () => {
  const { service, chat, criteria } = setup();
  const account = randomUUID();
  const reserve = async () => {};
  chat.mockReset().mockResolvedValueOnce({ text: '航班候选，天气未核验', criteria, unverifiedConstraints: ['不下雨'] })
    .mockResolvedValue({ text: '继续说明' });
  try {
    const first = await service.send(account, message, reserve);
    await expect(service.read(account)).resolves.toEqual({ turns: [first] });
    for (let i = 2; i <= 8; i++) await service.send(account, { id: `turn-${i}`, text: '解释一下' }, reserve);
    expect(chat.mock.calls[7][0]).toMatchObject({ previous: criteria, unverifiedConstraints: ['不下雨'] });
    expect(chat.mock.calls[7][0].messages.some((item: { content: string }) => item.content.includes('天气未核验'))).toBe(false);
    chat.mockResolvedValueOnce({ text: '已取消天气要求', criteria, unverifiedConstraints: [] });
    await service.send(account, { id: 'turn-9', text: '不要求天气了' }, reserve);
    await service.send(account, { id: 'turn-10', text: '返程晚一点' }, reserve);
    expect(chat.mock.calls[9][0]).toMatchObject({ unverifiedConstraints: [] });
    await service.reset(account);
    await service.send(account, message, reserve);
    expect(chat.mock.calls[10][0]).not.toHaveProperty('unverifiedConstraints');
  } finally { await service.onModuleDestroy(); }
});

(database ? it : it.skip)('restores a PostgreSQL checkpoint in a new service instance', async () => {
  const prior = process.env.TRIP_CHAT_DATABASE_URL;
  process.env.TRIP_CHAT_DATABASE_URL = database!;
  const { service, chat } = setup();
  chat.mockReset().mockResolvedValue({ text: '仅为航班候选', unverifiedConstraints: ['不下雨'] });
  const next = setup();
  const account = randomUUID();
  try {
    const saved = await service.send(account, message, async () => {});
    await expect(next.service.read(account)).resolves.toEqual({ turns: [saved] });
    expect(next.chat).not.toHaveBeenCalled();
    await next.service.send(account, { id: 'turn-2', text: '返程晚一点' }, async () => {});
    expect(next.chat.mock.calls[0][1]).toEqual({ ...chat.mock.calls[0][1], turn: 2 });
    expect(next.chat.mock.calls[0][0]).toMatchObject({ unverifiedConstraints: ['不下雨'] });
    await next.service.reset(account);
    await expect(service.read(account)).resolves.toEqual({ turns: [] });
  } finally {
    await Promise.all([service.onModuleDestroy(), next.service.onModuleDestroy()]);
    if (prior === undefined) delete process.env.TRIP_CHAT_DATABASE_URL;
    else process.env.TRIP_CHAT_DATABASE_URL = prior;
  }
});
