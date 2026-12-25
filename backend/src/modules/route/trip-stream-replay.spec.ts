import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { TripStreamEnvelope } from './trip-stream-journal';
import { TripConversationService } from './trip-conversation.service';
import { stepAgent } from './trip-agent.fixture';
import { AiTripController } from './ai-trip.controller';

function responseFixture() {
  return Object.assign(new EventEmitter(), { status: jest.fn(), setHeader: jest.fn(), flushHeaders: jest.fn(),
    write: jest.fn().mockReturnValue(true), end: jest.fn(), destroy: jest.fn() });
}

it('GET replays durable cursors with read authentication only and isolates account/session', async () => {
  const account = randomUUID();
  const chat = jest.fn(async (_a, _b, _c, _d, emit) => { emit({ type: 'text-delta', delta: '合成回复' }); return { text: '合成回复' }; });
  const service = new TripConversationService(stepAgent(chat) as never);
  const reserve = jest.fn().mockResolvedValue(undefined);
  const frames: TripStreamEnvelope[] = [];
  const input = { id: 'replay', text: '合成问题', sessionId: null };
  const result = await service.sendMessage(account, input, reserve, undefined, frame => frames.push(frame));
  expect(frames.map(frame => frame.id)).toEqual([1, 2, 3]);
  expect(frames[0]).toMatchObject({ requestId: 'replay', event: { type: 'start', sessionId: result.sessionId } });
  const user = jest.fn().mockResolvedValue({ id: account });
  const controller = new AiTripController({} as never, {} as never, {} as never, { user } as never, {} as never, service, {} as never, { record: jest.fn() } as never);
  const request = {};
  const replay = responseFixture();
  await controller.replayConversation(request as never, 'replay', { after: '1', sessionId: result.sessionId }, replay as never);
  expect(user).toHaveBeenCalledWith(request);
  expect(replay.write.mock.calls.map(([frame]) => JSON.parse(frame.slice(6)))).toEqual(frames.slice(1));
  expect(reserve).toHaveBeenCalledTimes(1); expect(chat).toHaveBeenCalledTimes(1);
  await expect(service.streamPage(randomUUID(), 'replay', result.sessionId, 0)).rejects.toMatchObject({ status: 404 });
  await expect(service.streamPage(account, 'replay', randomUUID(), 0)).rejects.toMatchObject({ status: 404 });
  await expect(service.streamPage(account, 'replay', result.sessionId, 4)).rejects.toMatchObject({ status: 400 });
  const repeated: TripStreamEnvelope[] = [];
  await service.sendMessage(account, input, reserve, undefined, frame => repeated.push(frame));
  expect(repeated).toEqual(frames);
  await service.reset(account);
  const next = await service.sendMessage(account, { id: 'replay', text: '新的问题', sessionId: null }, reserve, undefined, () => {});
  expect(next.sessionId).not.toBe(result.sessionId);
  await expect(service.streamPage(account, 'replay', undefined, 0)).rejects.toMatchObject({ status: 409 });
  expect((await service.streamPage(account, 'replay', result.sessionId, 2)).events).toEqual(frames.slice(2));
  await service.onModuleDestroy();
});

it('GET disconnect releases readers while paid work completes; terminal errors cannot restart', async () => {
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  const account = randomUUID();
  const chat = jest.fn(async () => { started(); await wait; return { text: '完成' }; });
  const reserve = jest.fn().mockResolvedValue(undefined);
  const service = new TripConversationService(stepAgent(chat) as never);
  const frames: TripStreamEnvelope[] = [];
  const input = { id: 'disconnect-get', text: '合成问题', sessionId: null };
  const pending = service.sendMessage(account, input, reserve, undefined, frame => frames.push(frame));
  await began;
  const session = (frames[0].event as { sessionId: string }).sessionId;
  const controller = new AiTripController({} as never, {} as never, {} as never,
    { user: async () => ({ id: account }) } as never, {} as never, service, {} as never, { record: jest.fn() } as never);
  const response = responseFixture();
  response.write.mockImplementation(() => { response.emit('close'); return true; });
  await controller.replayConversation({} as never, input.id, { after: '0', sessionId: session }, response as never);
  expect(controller['streamReaders'].size).toBe(0);
  expect(chat).toHaveBeenCalledTimes(1); expect(reserve).toHaveBeenCalledTimes(1);
  finish(); await pending;
  chat.mockRejectedValueOnce(new Error('private provider failure'));
  const failed = { id: 'failure-never-restart', text: '合成失败', sessionId: session };
  await expect(service.sendMessage(account, failed, reserve, undefined, () => {})).rejects.toThrow();
  const terminal = await service.streamPage(account, failed.id, session, 0);
  expect(terminal.events.at(-1)?.event.type).toBe('error');
  expect(JSON.stringify(terminal.events)).not.toContain('private');
  await expect(service.sendMessage(account, failed, reserve)).rejects.toMatchObject({ status: 409 });
  expect(chat).toHaveBeenCalledTimes(2); expect(reserve).toHaveBeenCalledTimes(2);
  await service.onModuleDestroy();
});

it('bounds GET readers and rejects unauthenticated access before reading', async () => {
  const streamPage = jest.fn();
  const user = jest.fn().mockRejectedValue({ status: 401 });
  const controller = new AiTripController({} as never, {} as never, {} as never, { user } as never, {} as never,
    { streamPage } as never, {} as never, { record: jest.fn() } as never);
  await expect(controller.replayConversation({} as never, 'request', {}, responseFixture() as never)).rejects.toMatchObject({ status: 401 });
  expect(streamPage).not.toHaveBeenCalled();
  user.mockResolvedValue({ id: 'account' });
  controller['streamReaders'].set('account', 4);
  await expect(controller.replayConversation({} as never, 'request', {}, responseFixture() as never)).rejects.toMatchObject({ status: 429 });
  expect(streamPage).not.toHaveBeenCalled();
});

it('journal write failure surfaces a terminal notice and never repeats a paid attempt', async () => {
  const account = randomUUID();
  const chat = jest.fn(async (_a, _b, _c, _d, emit) => { emit({ type: 'text-delta', delta: '合成' }); return { text: '合成' }; });
  const service = new TripConversationService(stepAgent(chat) as never);
  const context = await service['getStore']();
  const original = context.journal.append.bind(context.journal);
  const append = jest.spyOn(context.journal, 'append');
  append.mockImplementation((key, owner, event) => event.type === 'text-delta' ? Promise.reject(new Error('private database detail')) : original(key, owner, event));
  const frames: TripStreamEnvelope[] = [];
  const reserve = jest.fn().mockResolvedValue(undefined);
  const input = { id: 'write-failure', text: '合成问题', sessionId: null };
  await expect(service.sendMessage(account, input, reserve, undefined, frame => frames.push(frame))).rejects.toThrow();
  expect(frames.map(frame => frame.event.type)).toEqual(['start', 'error']);
  expect(JSON.stringify(frames)).not.toContain('private');
  const recovered = await service.sendMessage(account, input, reserve);
  expect(recovered.turn.reply.text).toBe('合成');
  expect(chat).toHaveBeenCalledTimes(1); expect(reserve).toHaveBeenCalledTimes(1);
  await service.onModuleDestroy();
});

const database = process.env.TEST_TRIP_AI_DATABASE_URL;
(database ? it : it.skip)('replays an active durable journal from a second PostgreSQL instance without paid work', async () => {
  const prior = process.env.TRIP_CHAT_DATABASE_URL;
  process.env.TRIP_CHAT_DATABASE_URL = database;
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  const chat = jest.fn(async (_a, _b, _c, _d, emit) => { emit({ type: 'text-delta', delta: '跨实例' }); started(); await wait; return { text: '跨实例' }; });
  const siblingChat = jest.fn();
  const first = new TripConversationService(stepAgent(chat) as never);
  const second = new TripConversationService(stepAgent(siblingChat) as never);
  const reserve = jest.fn().mockResolvedValue(undefined);
  const account = randomUUID();
  const frames: TripStreamEnvelope[] = [];
  try {
    const pending = first.sendMessage(account, { id: 'pg-replay', text: '合成问题', sessionId: null }, reserve, undefined, frame => frames.push(frame));
    await began;
    const session = (frames[0].event as { sessionId: string }).sessionId;
    const active = await second.streamPage(account, 'pg-replay', session, 0);
    expect(active.terminal).toBe(false);
    expect(active.events[0]).toEqual(frames[0]);
    finish(); await pending;
    const replay = await second.streamPage(account, 'pg-replay', session, 1);
    expect(replay.events.map(frame => frame.id)).toEqual([2, 3]);
    expect(replay.terminal).toBe(true);
    expect(siblingChat).not.toHaveBeenCalled(); expect(reserve).toHaveBeenCalledTimes(1);
  } finally {
    finish(); await first.onModuleDestroy(); await second.onModuleDestroy();
    if (prior === undefined) delete process.env.TRIP_CHAT_DATABASE_URL; else process.env.TRIP_CHAT_DATABASE_URL = prior;
  }
}, 15_000);
