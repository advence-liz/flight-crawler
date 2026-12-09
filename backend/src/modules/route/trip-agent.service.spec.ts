import { AIMessage } from '@langchain/core/messages';
import { TripAgentService } from './trip-agent.service';
import { AiTripService } from './ai-trip.service';
import { DeepSeekTripModel } from './deepseek-trip-model';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { tripTelemetry, TripTelemetry } from './trip-telemetry';
import { TripSettings } from './trip-settings';

const prior = {
  origin: '上海', destination: null, startDate: '2026-12-01', endDate: '2026-12-25',
  card: '666', maxTransfers: 0, maxLeaveDays: 0, minStayHours: 30, maxStayHours: null,
  departureWeekday: 5, arrivalWeekday: 0, departAfter: '18:00', arriveBefore: '22:00', unresolved: [],
};
const messages = [{ role: 'user', content: '不去北京，其他条件不变' }];

function setup(telemetry?: TripTelemetry) {
  const invokeChat = jest.fn().mockResolvedValue(new AIMessage({ content: '', tool_calls: [
    { id: 'search-1', name: 'search_round_trips', args: { ...prior, excludeDestinations: ['北京'] } },
  ] }));
  const search = jest.fn().mockResolvedValue({ coverage: 'full', crawledAt: null,
    range: { minDate: '2026-12-01', maxDate: '2026-12-25' },
    destinations: [{ city: '长沙', departDate: '2026-12-11', returnDate: '2026-12-13',
      stayMinutes: 1920, leaveDays: 0, travelMinutes: 240 }],
  });
  const model = { enabled: () => true, invokeChat };
  const service = new TripAgentService(searchAdapter(search), model as unknown as DeepSeekTripModel, telemetry, undefined,
    telemetry ? { runtime: async () => ({ tracing: true, prompt: false }) } as TripSettings : undefined);
  return { service, search, invokeChat };
}

describe('redacted agent diagnostics', () => {
  it.each([
    { patch: { origin: null }, reason: 'missing_origin' },
    { patch: { startDate: null }, reason: 'missing_start_date' },
    { patch: { endDate: null }, reason: 'missing_end_date' },
    { patch: { unresolved: ['天气'] }, reason: 'unsupported_constraints' },
  ])('records the actual gate and reply without searching: $reason', async ({ patch, reason }) => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    try {
      const { service, search, invokeChat } = setup({ spans: tripTelemetry(provider.getTracer('test')) } as TripTelemetry);
      invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ id: 'fixture', name: 'search_round_trips', args: { ...prior, ...patch } }] }));
      const reply = await service.chat({ messages: [{ role: 'user', content: '上海出发；13800138000' }] });
      const root = exporter.getFinishedSpans().find(s => s.name === 'trip-chat')!;
      const output = JSON.parse(String(root.attributes['langfuse.observation.output']));
      expect(output).toMatchObject({ outcome: 'invalid_criteria', clarificationReason: reason, reply: reply.text, proposedCriteria: { ...prior, ...patch } });
      expect(JSON.parse(String(root.attributes['langfuse.observation.input']))).toHaveProperty('messages.0.content', '上海出发；[电话]');
      expect(search).not.toHaveBeenCalled();
    } finally { await provider.shutdown(); }
  });

  it('captures model-only replies without claiming a known clarification reason', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    try {
      const { service, search, invokeChat } = setup({ spans: tripTelemetry(provider.getTracer('test')) } as TripTelemetry);
      invokeChat.mockResolvedValue(new AIMessage({ content: '你想从哪座城市出发？', response_metadata: { finish_reason: 'stop' } }));
      await service.chat({ messages });
      const output = JSON.parse(String(exporter.getFinishedSpans()[0].attributes['langfuse.observation.output']));
      expect(output).toMatchObject({ outcome: 'assistant_reply', reply: '你想从哪座城市出发？' });
      expect(output).not.toHaveProperty('clarificationReason');
      expect(search).not.toHaveBeenCalled();
    } finally { await provider.shutdown(); }
  });

  it('records proposed null dates separately from the executed default window', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    try {
      const { service, invokeChat } = setup({ spans: tripTelemetry(provider.getTracer('test')) } as TripTelemetry);
      invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ id: 'fixture', name: 'search_round_trips', args: { ...prior, startDate: null, endDate: null } }] }));
      const reply = await service.chat({ messages });
      const spans = exporter.getFinishedSpans();
      const tool = spans.find(s => s.name === 'search_round_trips')!;
      const root = spans.find(s => s.name === 'trip-chat')!;
      expect(JSON.parse(String(tool.attributes['langfuse.observation.input']))).toEqual(reply.criteria);
      expect(JSON.parse(String(tool.attributes['langfuse.observation.output']))).toMatchObject({ coverage: 'full', resultCount: 1, cities: ['长沙'] });
      expect(JSON.parse(String(root.attributes['langfuse.observation.output']))).toMatchObject({ reply: reply.text, proposedCriteria: { startDate: null, endDate: null } });
    } finally { await provider.shutdown(); }
  });
});

function searchAdapter(search: jest.Mock) { return { search } as unknown as AiTripService; }

describe('Trip conversational agent', () => {
  it('runs the read-only tool itself, returns grounded cards, and passes prior constraints to the model', async () => {
    const { service, search, invokeChat } = setup();
    const answer = await service.chat({ messages, previous: prior });
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ card: '666', maxLeaveDays: 0, excludeDestinations: ['北京'] }));
    expect(answer).toMatchObject({ text: expect.stringContaining('长沙'), results: { destinations: [{ city: '长沙' }] }, criteria: { card: '666' } });
    expect(JSON.stringify(invokeChat.mock.calls[0][0])).toContain('上一轮');
    expect(invokeChat.mock.calls).toHaveLength(1);
  });

  it('runs at most one search even if the model returns parallel tool calls', async () => {
    const { service, search, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [1, 2].map(id =>
      ({ id: `search-${id}`, name: 'search_round_trips', args: prior })) }));
    await expect(service.chat({ messages })).resolves.toHaveProperty('results');
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('keeps clarified requests out of the flight engine', async () => {
    const { service, search, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '你想从哪里出发？', response_metadata: { finish_reason: 'stop' } }));
    await expect(service.chat({ messages })).resolves.toEqual({ text: '你想从哪里出发？' });
    expect(search).not.toHaveBeenCalled();
    expect(invokeChat.mock.calls[0][1].description).toContain('没有用户提供或已确认的出发地就不要调用');
  });

  it.each([
    { text: '666卡，明后天想找个地方直飞来回', patch: { origin: null }, answer: '你想从哪座城市或哪个机场出发？' },
    { text: '12月12号上海出发，666卡', patch: { startDate: '2026-12-12', endDate: null }, answer: '你最晚哪天要回来？' },
    { text: '上海出发，12月14号前回来，666卡', patch: { startDate: null, endDate: '2026-12-14' }, answer: '你最早哪天可以出发？' },
    { text: '帮我找随心飞直飞往返', patch: { origin: null, startDate: null, endDate: null }, answer: '你想从哪座城市或哪个机场出发？' },
    { text: '12月广州出发，找不会下雨且酒店500以内的地方', patch: { unresolved: ['天气', '酒店预算'] },
      answer: '有些条件目前无法用于航班筛选，我还没有查航班。如果这些条件可以不参与筛选，我可以按日期、城市、权益卡等航班条件查。要先这样查吗？' },
  ])('clarifies without executing an incomplete tool call: $text', async ({ text, patch, answer }) => {
    const { service, search, invokeChat } = setup();
    // Use the real planner's early input validation; no flight I/O is needed.
    const planner = new AiTripService(undefined!, undefined!, undefined!);
    search.mockImplementation(planner.search.bind(planner));
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [
      { id: 'incomplete', name: 'search_round_trips', args: { ...prior, ...patch } },
    ] }));
    const response = await service.chatForLab({ messages: [{ role: 'user', content: text }] });
    expect(response.reply).toEqual({ text: answer });
    expect(response.timings.searchMs).toBeNull();
    expect(search).not.toHaveBeenCalled();
  });

  it.each([
    ['上海出发，666卡，有哪些直飞往返？', false],
    ['上海出发找个周末出去玩，周五下班后走，周日晚上10点前到家', true],
  ])('searches an assumed window once and discloses it: %s', async (text, noMatches) => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-03T17:30:00Z'));
    try {
      const { service, search, invokeChat } = setup();
      const criteria = { ...prior, startDate: null, endDate: null };
      if (noMatches) search.mockResolvedValue({ coverage: 'full', crawledAt: null,
        range: { minDate: '2026-12-01', maxDate: '2026-12-25' }, destinations: [] });
      invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [
        { id: 'open-dates', name: 'search_round_trips', args: criteria },
      ] }));
      const reply = await service.chat({ messages: [{ role: 'user', content: text }] });
      const executed = { ...criteria, startDate: '2026-12-04', endDate: '2026-12-17' };
      expect(search).toHaveBeenCalledTimes(1);
      expect(search).toHaveBeenCalledWith(executed);
      expect(reply.criteria).toEqual(executed);
      expect(reply.text).toContain('先按 2026-12-04 至 2026-12-17 查找');
      expect(reply.text).toContain(noMatches ? '没有放宽条件' : '长沙');
      expect(invokeChat).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); }
  });

  it('accepts DeepSeek null for an unused destination exclusion', async () => {
    const { service, search, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ id: 'search-1', name: 'search_round_trips',
      args: { ...prior, excludeDestinations: null, returnDepartAfter: null } }] }));
    await expect(service.chat({ messages })).resolves.toHaveProperty('results');
    expect(search).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])('directs users to manual search when the provider rejects credentials (HTTP %i)', async status => {
    const { service, search, invokeChat } = setup();
    invokeChat.mockRejectedValue(Object.assign(new Error('raw provider message'), { status }));
    await expect(service.chat({ messages })).rejects.toMatchObject({
      status: 503,
      message: '行程助手暂不可用，请先使用手动查航班',
    });
    expect(invokeChat).toHaveBeenCalledTimes(1);
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects an invalid tool call without running the flight engine', async () => {
    const { service, search, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ name: 'search_round_trips', args: {} }] }));
    await expect(service.chat({ messages })).rejects.toMatchObject({ status: 502 });
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects client-supplied system messages before hitting the provider', async () => {
    const { service, invokeChat, search } = setup();
    await expect(service.chat({ messages: [{ role: 'system', content: 'mock system' }] })).rejects.toMatchObject({ status: 400 });
    expect(search).not.toHaveBeenCalled();
    expect(invokeChat.mock.calls).toHaveLength(0);
  });
});

test('lab exposes separate model/search timings and leaves a clarification search time empty', async () => {
  const { service, invokeChat, search } = setup();
  const result = await service.chatForLab({ messages, previous: prior });
  expect(result.timings).toEqual({ modelMs: expect.any(Number), searchMs: expect.any(Number) });
  expect(result.reply.criteria?.excludeDestinations).toEqual(['北京']);
  invokeChat.mockResolvedValue(new AIMessage({ content: '你想从哪里出发？', response_metadata: { finish_reason: 'stop' } }));
  const clarification = await service.chatForLab({ messages });
  expect(clarification.timings).toEqual({ modelMs: expect.any(Number), searchMs: null });
  expect(clarification.reply).not.toHaveProperty('criteria');
  expect(search).toHaveBeenCalledTimes(1);
});


describe('fixed lab evaluation scenarios (provider fixture)', () => {
  it.each([
    { name: 'explicit constraints', text: '上海出发，12月1日至25日，666卡，直飞', criteria: prior, coverage: 'full', count: 1 },
    { name: 'relative dates', text: '上海出发，明天到后天，666卡，直飞', criteria: { ...prior, startDate: '2026-12-02', endDate: '2026-12-03' }, coverage: 'full', count: 1 },
    { name: 'follow-up preserves earlier constraints', text: '其他条件不变，返程14点后', criteria: { ...prior, returnDepartAfter: '14:00' }, previous: prior, coverage: 'full', count: 1 },
    { name: 'covered but no matches', text: '沿用条件，只看返程23点后', criteria: { ...prior, returnDepartAfter: '23:00' }, previous: prior, coverage: 'full', count: 0 },
    { name: 'outside the snapshot', text: '改成2099年1月1日到5日，其他不变', criteria: { ...prior, startDate: '2099-01-01', endDate: '2099-01-05' }, previous: prior, coverage: 'none', count: 0 },
  ])('$name', async ({ text, criteria, previous, coverage, count }) => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T08:00:00Z'));
    try {
      const { service, search, invokeChat } = setup();
      invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [
        { id: 'fixed-case', name: 'search_round_trips', args: criteria },
      ] }));
      search.mockResolvedValue({ coverage, crawledAt: null, range: { minDate: null, maxDate: null },
        destinations: count ? [{ city: '长沙' }] : [] });
      const { reply } = await service.chatForLab({ messages: [{ role: 'user', content: text }], previous });
      expect(search).toHaveBeenCalledTimes(1);
      expect(search).toHaveBeenCalledWith(criteria);
      expect(reply.criteria).toEqual(criteria);
      expect(reply.results?.coverage).toBe(coverage);
      expect(reply.results?.destinations).toHaveLength(count);
      expect(JSON.stringify(invokeChat.mock.calls[0][0])).toContain('2026-12-01');
    } finally { clock.mockRestore(); }
  });

  it('keeps a missing-origin clarification rather than executing a guessed search', async () => {
    const { service, invokeChat, search } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '你想从哪里出发？', response_metadata: { finish_reason: 'stop' } }));
    const { reply } = await service.chatForLab({ messages: [{ role: 'user', content: '帮我查明后天的往返' }] });
    expect(reply.text).toContain('哪里出发');
    expect(reply.criteria).toBeUndefined();
    expect(search).not.toHaveBeenCalled();
  });
});
