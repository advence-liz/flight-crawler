import { AIMessage } from '@langchain/core/messages';
import { TripAgentService } from './trip-agent.service';
import type { TripStreamEnvelope } from './trip-stream-journal';
import { type TripStreamEvent, type TripToolEvent, TripSseWriter } from './trip-stream';
import { EventEmitter } from 'node:events';
import { TripConversationService } from './trip-conversation.service';
import { stepAgent } from './trip-agent.fixture';
import { randomUUID } from 'node:crypto';
import { AiTripController } from './ai-trip.controller';

it('buffers possible planning text, never exposes tool arguments, and emits searching at actual execution', async () => {
  const events: TripStreamEvent[] = [];
  const search = jest.fn(async () => {
    expect(events.at(-1)).toEqual({ type: 'progress', stage: 'searching' });
    return { coverage: 'full', range: {}, destinations: [] };
  });
  const invokeChat = jest.fn(async (_messages, _tools, _signal, _prompt, onDelta) => {
    if (invokeChat.mock.calls.length === 1) expect(events).toEqual([{ type: 'progress', stage: 'answering' }]);
    onDelta('内部计划：声称所有要求已满足');
    return new AIMessage({ content: '内部计划：声称所有要求已满足', tool_calls: [{ id: 'search', name: 'search_round_trips', args: {
      origin: '上海', destination: null, startDate: '2026-12-01', endDate: '2026-12-14', card: null,
      maxTransfers: 0, maxLeaveDays: null, minStayHours: null, maxStayHours: null, departureWeekday: null,
      arrivalWeekday: null, departAfter: null, arriveBefore: null, unresolved: [],
    } }] });
  });
  const agent = new TripAgentService({ search } as never, { enabled: () => true, invokeChat } as never);
  const result = await agent.chat({ messages: [{ role: 'user', content: '上海往返' }] }, undefined, undefined, true, event => events.push(event));
  expect(result.results).toBeDefined();
  expect(events).toEqual([
    { type: 'progress', stage: 'answering' },
    { type: 'tool', id: 't1', name: 'search_round_trips', label: '查询航班快照', status: 'running', summary: '上海 出发 · 2026-12-01 至 2026-12-14' },
    { type: 'progress', stage: 'searching' },
    { type: 'tool', id: 't1', name: 'search_round_trips', label: '查询航班快照', status: 'completed', summary: '未找到匹配的往返候选', outcome: 'empty' },
    { type: 'progress', stage: 'answering' },
  ]);
});

it('emits bounded sanitized tool timeline events with outcomes and never planning text or raw arguments', async () => {
  const events: TripStreamEvent[] = [];
  const search = jest.fn(async () => ({
    coverage: 'full', range: { minDate: '2026-12-01', maxDate: '2027-01-05' }, crawledAt: '2026-12-22T00:00:00.000Z',
    destinations: [{ city: '福州', departDate: '2026-12-24', returnDate: '2026-12-26' }, { city: '哈尔滨', departDate: '2026-12-24', returnDate: '2026-12-26' }],
  }));
  const getCoverage = jest.fn().mockResolvedValue({ range: { minDate: '2026-12-01', maxDate: '2027-01-05' }, crawledAt: null, total: 2, today: '2026-12-22' });
  const getForecast = jest.fn().mockResolvedValue({
    city: '福州', requestedCity: '福州', range: { startDate: '2026-12-24', endDate: '2026-12-26' }, coverage: 'full',
    forecastRange: { from: '2026-12-22', to: '2027-01-06' }, source: 'open-meteo', timezone: 'Asia/Shanghai',
    days: [{ date: '2026-12-24', maxC: 18, minC: 10, precipitationProbabilityMax: 10 }], uncoveredDates: [],
    threshold: { minDailyHighC: 20, maxDailyHighC: null, minDailyLowC: null }, requirementMet: false,
    meetingDates: [], failingDates: ['2026-12-26'], note: '',
  });
  const invokeChat = jest.fn()
    .mockResolvedValueOnce(new AIMessage({ content: '内部思考：已核验所有要求', tool_calls: [
      { id: 's', name: 'search_round_trips', args: { origin: '上海', destination: null, startDate: '2026-12-24', endDate: '2026-12-26',
        card: null, maxTransfers: 0, maxLeaveDays: null, minStayHours: null, maxStayHours: null, departureWeekday: null,
        arrivalWeekday: null, departAfter: null, arriveBefore: null, unresolved: [] } },
      { id: 'w', name: 'get_weather', args: { city: '福州\n市', startDate: '2026-12-24', endDate: '2026-12-26', minDailyHighC: 20 } },
      { id: 'c', name: 'get_travel_calendar', args: { startDate: '2026-12-24', endDate: '2026-12-27' } },
      { id: 'v', name: 'get_flight_data_coverage', args: {} },
    ] }))
    .mockResolvedValueOnce(new AIMessage({ content: '核验完成。', response_metadata: { finish_reason: 'stop' } }));
  const service = new TripAgentService({ search, getCoverage } as never, { enabled: () => true, invokeChat } as never,
    undefined, undefined, undefined, { getForecast } as never);
  const reply = await service.chat({ messages: [{ role: 'user', content: '上海出发找 20 度以上' }] }, undefined, undefined, true, event => events.push(event));
  const tools = events.filter((event): event is TripToolEvent => event.type === 'tool');
  // All calls of the round start together, then finish at the barrier in model call order.
  expect(tools.map(event => [event.name, event.status, event.outcome])).toEqual([
    ['search_round_trips', 'running', undefined],
    ['get_weather', 'running', undefined],
    ['get_travel_calendar', 'running', undefined],
    ['get_flight_data_coverage', 'running', undefined],
    ['search_round_trips', 'completed', 'ok'],
    ['get_weather', 'completed', 'excluded'],
    ['get_travel_calendar', 'completed', 'ok'],
    ['get_flight_data_coverage', 'completed', 'ok'],
  ]);
  expect(tools[0].summary).toBe('上海 出发 · 2026-12-24 至 2026-12-26');
  expect(tools[4].summary).toBe('找到 2 个候选：福州、哈尔滨');
  expect(tools[1].summary).toBe('福州 市 · 2026-12-24 至 2026-12-26 · 最高≥20°C');
  expect(tools[5].summary).toContain('不满足日期：2026-12-26');
  expect(tools[5].summary).toContain('已排除候选：福州');
  expect(tools[6].summary).toContain('2026-12-24 至 2026-12-27 ·');
  expect(tools[7].summary).toBe('覆盖 2026-12-01 至 2027-01-05');
  expect(tools.every(event => event.summary.length <= 160 && !/[\u0000-\u001f]/.test(event.summary))).toBe(true);
  const serialized = JSON.stringify(events);
  expect(serialized).not.toContain('内部思考');
  expect(serialized).not.toContain('maxTransfers');
  expect(serialized).not.toContain('unverifiedConstraints');
  expect(reply.results?.destinations.map(item => item.city)).toEqual(['哈尔滨']);
});

it('releases validated native text boundaries before persistence but no text for invalid finish or memory claims', async () => {
  const events: TripStreamEvent[] = [];
  const invokeChat = jest.fn(async (_messages, _tools, _signal, _prompt, onDelta) => {
    onDelta('  从哪'); onDelta('里出发？  ');
    expect(events).toEqual([{ type: 'progress', stage: 'answering' }]);
    return new AIMessage({ content: '  从哪里出发？  ', response_metadata: { finish_reason: 'stop' } });
  });
  const agent = new TripAgentService({} as never, { enabled: () => true, invokeChat } as never);
  const input = { messages: [{ role: 'user', content: '想旅行' }] };
  await expect(agent.chat(input, undefined, undefined, true, event => events.push(event))).resolves.toEqual({ text: '从哪里出发？' });
  expect(events.filter(event => event.type === 'text-delta')).toEqual([{ type: 'text-delta', delta: '从哪' }, { type: 'text-delta', delta: '里出发？' }]);
  for (const [content, finish_reason] of [['不完整', 'length'], ['已记住你的偏好', 'stop']]) {
    events.length = 0;
    invokeChat.mockImplementationOnce(async (_a, _b, _c, _d, onDelta) => {
      onDelta(content); return new AIMessage({ content, response_metadata: { finish_reason } });
    });
    await expect(agent.chat(input, undefined, undefined, true, event => events.push(event))).rejects.toMatchObject({ status: 502 });
    expect(events.some(event => event.type === 'text-delta')).toBe(false);
  }
  events.length = 0;
  invokeChat.mockImplementationOnce(async (_a, _b, _c, _d, onDelta) => {
    const content = '{"internal":"tool arguments"}';
    onDelta(content); return new AIMessage({ content, response_metadata: { finish_reason: 'stop' } });
  });
  await agent.chat(input, undefined, undefined, true, event => events.push(event));
  expect(events.some(event => event.type === 'text-delta')).toBe(false);
});

it('joins disconnected streaming work with same-ID JSON fallback before reserve and replays saved results', async () => {
  let complete!: () => void;
  const pending = new Promise<void>(resolve => { complete = resolve; });
  const events: TripStreamEvent[] = [];
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const chat = jest.fn(async (_input, _trace, _timings, _memory, emit) => {
    emit({ type: 'text-delta', delta: '合成答复' });
    entered();
    await pending;
    return { text: '合成答复' };
  });
  const service = new TripConversationService(stepAgent(chat) as never);
  const reserve = jest.fn().mockResolvedValue(undefined);
  const account = randomUUID();
  const input = { id: 'shared-1', text: '想旅行', sessionId: null };
  const streaming = service.sendMessage(account, input, reserve, event => events.push(event));
  await started;
  const json = service.sendMessage(account, input, reserve);
  complete();
  const result = await streaming;
  await expect(json).resolves.toEqual(result);
  await expect(service.sendMessage(account, input, reserve)).resolves.toEqual(result);
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(chat).toHaveBeenCalledTimes(1);
  expect(events[0]).toEqual({ type: 'start', sessionId: result.sessionId });
  await expect(service.read(account)).resolves.toEqual({ turns: [result.turn] });
  await service.onModuleDestroy();
});

it('bounds backpressure and disconnects transport without throwing into the turn', () => {
  jest.useFakeTimers();
  const response = Object.assign(new EventEmitter(), { write: jest.fn().mockReturnValue(false), end: jest.fn(), destroy: jest.fn() });
  const writer = new TripSseWriter(response as never, 100, 5);
  writer.emit({ type: 'start' });
  writer.emit({ type: 'text-delta', delta: 'x'.repeat(200) });
  expect(response.destroy).toHaveBeenCalledTimes(1);
  writer.emit({ type: 'error', message: 'ignored' });
  expect(response.write).toHaveBeenCalledTimes(1);
  const slow = Object.assign(new EventEmitter(), { write: jest.fn().mockReturnValue(false), end: jest.fn(), destroy: jest.fn() });
  const second = new TripSseWriter(slow as never, 100, 5);
  second.emit({ type: 'start' }); second.finish();
  jest.advanceTimersByTime(6);
  expect(slow.destroy).toHaveBeenCalledTimes(1);
  jest.useRealTimers();
});

function responseFixture() {
  const response = Object.assign(new EventEmitter(), { status: jest.fn(), setHeader: jest.fn(), flushHeaders: jest.fn(),
    write: jest.fn().mockReturnValue(true), end: jest.fn(), destroy: jest.fn() });
  const events = () => response.write.mock.calls.map(([frame]) => (JSON.parse(frame.slice(6)) as TripStreamEnvelope).event);
  return { response, events };
}

it('rejects unsupported streams before headers or reserve and preserves site write authentication', async () => {
  const user = jest.fn().mockResolvedValue({ id: 'account', isAdmin: false });
  const sendMessage = jest.fn();
  const controller = new AiTripController({} as never, { streamingEnabled: () => false } as never, {} as never,
    { user } as never, {} as never, { sendMessage } as never, {} as never, { record: jest.fn() } as never);
  const { response } = responseFixture();
  const request = {};
  await expect(controller.streamConversation(request as never, {}, response as never)).rejects.toMatchObject({ status: 501 });
  expect(user).toHaveBeenCalledWith(request, true);
  expect(response.flushHeaders).not.toHaveBeenCalled();
  expect(sendMessage).not.toHaveBeenCalled();
});

it('only emits result after persisted completion and ends with one sanitized error on failure', async () => {
  let complete!: () => void;
  const wait = new Promise<void>(resolve => { complete = resolve; });
  const account = randomUUID();
  let answered!: () => void;
  const answering = new Promise<void>(resolve => { answered = resolve; });
  const chat = jest.fn(async (_a, _b, _c, _d, emit) => {
    emit({ type: 'text-delta', delta: '合成答复' }); answered(); await wait; return { text: '合成答复' };
  });
  const service = new TripConversationService(stepAgent(chat) as never);
  const controller = new AiTripController({} as never, { streamingEnabled: () => true, enabled: () => true } as never, {} as never,
    { user: async () => ({ id: account, isAdmin: true }) } as never, {} as never, service,
    { runtime: async () => ({ chat: true, dailyMessages: 10 }) } as never, { record: jest.fn() } as never);
  const { response, events } = responseFixture();
  const input = { id: 'persisted', text: '合成问题', sessionId: null };
  const pending = controller.streamConversation({} as never, input, response as never);
  await answering;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(events().map(event => event.type)).toEqual(['start', 'text-delta']);
  complete(); await pending;
  const saved = await service.sendMessage(account, input, async () => { throw new Error('must not reserve again'); });
  expect(events().at(-1)).toEqual({ type: 'result', reply: saved.turn.reply, sessionId: saved.sessionId });
  expect(response.end).toHaveBeenCalledTimes(1);
  chat.mockRejectedValueOnce(new Error('secret provider details'));
  const failed = responseFixture();
  await controller.streamConversation({} as never, { id: 'failed', text: '合成失败' }, failed.response as never);
  expect(failed.events().at(-1)).toMatchObject({ type: 'error' });
  expect(JSON.stringify(failed.events())).not.toContain('secret');
  expect(failed.events().some(event => event.type === 'result')).toBe(false);
  expect(failed.response.end).toHaveBeenCalledTimes(1);
  const detached = responseFixture();
  detached.response.write.mockImplementation(frame => {
    if (JSON.parse(frame.slice(6)).event?.type === 'text-delta') detached.response.emit('close');
    return true;
  });
  const detachedInput = { id: 'detached', text: '合成断开' };
  await controller.streamConversation({} as never, detachedInput, detached.response as never);
  expect(detached.events().some(event => event.type === 'result')).toBe(false);
  await expect(service.sendMessage(account, detachedInput, async () => { throw new Error('must not reserve on recovery'); }))
    .resolves.toMatchObject({ turn: { reply: { text: '合成答复' } } });
  await service.onModuleDestroy();
});

const database = process.env.TEST_TRIP_AI_DATABASE_URL;
(database ? it : it.skip)('serializes same-ID streaming and JSON across real PostgreSQL service instances before reserve', async () => {
  const env = process.env;
  process.env = { ...env, TRIP_CHAT_DATABASE_URL: database };
  let finish!: () => void;
  const paused = new Promise<void>(resolve => { finish = resolve; });
  let began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const chat = jest.fn(async () => { began(); await paused; return { text: '跨实例合成结果' }; });
  const siblingChat = jest.fn();
  const first = new TripConversationService(stepAgent(chat) as never);
  const second = new TripConversationService(stepAgent(siblingChat) as never);
  const account = randomUUID();
  const input = { id: 'cross-instance', text: '合成旅行', sessionId: null };
  const reserve = jest.fn().mockResolvedValue(undefined);
  try {
    const streaming = first.sendMessage(account, input, reserve, () => {});
    await started;
    await second['getStore']();
    const json = second.sendMessage(account, input, reserve);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(reserve).toHaveBeenCalledTimes(1);
    finish();
    const result = await streaming;
    await expect(json).resolves.toEqual(result);
    expect(siblingChat).not.toHaveBeenCalled();
    expect(reserve).toHaveBeenCalledTimes(1);
    await expect(second.read(account)).resolves.toEqual({ turns: [result.turn] });
  } finally { finish(); await first.onModuleDestroy(); await second.onModuleDestroy(); process.env = env; }
}, 15_000);
