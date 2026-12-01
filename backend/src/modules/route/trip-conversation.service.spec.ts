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
    await service.send(id, { id: 'turn-2', text: '返程晚一点' }, reserve);
    expect(chat).toHaveBeenLastCalledWith({ previous: criteria, messages: [
      { role: 'user', content: message.text }, { role: 'assistant', content: '找到长沙' }, { role: 'user', content: '返程晚一点' },
    ] });
    await service.send(other, message, reserve);
    await service.reset(id);
    await expect(service.read(id)).resolves.toEqual({ turns: [] });
    await expect(service.read(other)).resolves.toMatchObject({ turns: [{ message }] });
    await service.send(id, message, reserve);
    expect(chat).toHaveBeenLastCalledWith({ previous: undefined, messages: [{ role: 'user', content: message.text }] });
  } finally {
    await service.onModuleDestroy();
  }
});

(database ? it : it.skip)('restores a PostgreSQL checkpoint in a new service instance', async () => {
  const prior = process.env.TRIP_CHAT_DATABASE_URL;
  process.env.TRIP_CHAT_DATABASE_URL = database!;
  const { service } = setup();
  const next = setup();
  const account = randomUUID();
  try {
    const saved = await service.send(account, message, async () => {});
    await expect(next.service.read(account)).resolves.toEqual({ turns: [saved] });
    expect(next.chat).not.toHaveBeenCalled();
    await next.service.reset(account);
    await expect(service.read(account)).resolves.toEqual({ turns: [] });
  } finally {
    await Promise.all([service.onModuleDestroy(), next.service.onModuleDestroy()]);
    if (prior === undefined) delete process.env.TRIP_CHAT_DATABASE_URL;
    else process.env.TRIP_CHAT_DATABASE_URL = prior;
  }
});
