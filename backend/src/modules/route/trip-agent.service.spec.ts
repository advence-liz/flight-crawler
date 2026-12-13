import { HttpException } from '@nestjs/common';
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

describe('account-level personal memory', () => {
  const content = '请记住，我以后默认从上海出发，只坐直飞';
  const memoryCall = { id: 'remember', name: 'update_travel_memory', args: {
    text: '已记住常用出发地和直飞偏好。', evidence: content, changes: { origin: '上海', maxTransfers: 0 },
  } };

  it('does not offer or acknowledge durable memory in stateless chat and lab requests', async () => {
    const { service, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [memoryCall] }));
    await expect(service.chat({ messages: [{ role: 'user', content }] })).rejects.toMatchObject({ status: 502 });
    expect(invokeChat.mock.calls[0][1].map((entry: { name: string }) => entry.name)).not.toContain('update_travel_memory');
    await expect(service.chatForLab({ messages: [{ role: 'user', content }] })).rejects.toMatchObject({ status: 502 });
  });

  it.each([content, '请更正我的长期偏好：上海出发，只坐直飞', '以后默认上海出发，只坐直飞'])('extracts only a validated preference update from an explicit request without searching: %s', async evidence => {
    const { service, invokeChat, search } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ ...memoryCall, args: { ...memoryCall.args, evidence } }] }));
    await expect(service.chat({ messages: [{ role: 'user', content: evidence }] }, undefined, undefined, true)).resolves.toEqual({
      text: memoryCall.args.text, memoryChanges: memoryCall.args.changes,
    });
    expect(invokeChat.mock.calls[0][1].map((entry: { name: string }) => entry.name)).toContain('update_travel_memory');
    expect(search).not.toHaveBeenCalled();
  });

  it('recalls existing preferences without requiring or authorizing a memory write', async () => {
    const { service, invokeChat } = setup();
    await expect(service.chat({ messages: [{ role: 'user', content: '按我记住的偏好找个周末' }],
      personalMemory: { origin: '上海', maxTransfers: 0 } }, undefined, undefined, true)).resolves.toHaveProperty('results');
    expect(invokeChat).toHaveBeenCalledTimes(1);
  });

  it('injects personal preferences as untrusted defaults below explicit current requirements', async () => {
    const { service, invokeChat } = setup();
    await service.chat({ messages, personalMemory: { origin: '杭州', maxTransfers: 0 } });
    const system = invokeChat.mock.calls[0][0][0].content;
    expect(system).toContain('跨会话旅行偏好');
    expect(system).toContain('杭州');
    expect(system).toContain('当前消息和本会话已明确条件优先');
  });

  it.each([
    { latest: '这次上海出发', evidence: '这次上海出发' },
    { latest: '不要记住上海出发', evidence: '不要记住上海出发' },
    { latest: '请不要永久记住上海出发。', evidence: '请不要永久记住上海出发。' },
    { latest: '你记住了哪些旅行偏好？', evidence: '你记住了哪些旅行偏好？' },
    { latest: '我的直飞长期偏好是什么', evidence: '我的直飞长期偏好是什么' },
    { latest: '我不希望你记住上海出发，只坐直飞', evidence: '我不希望你记住上海出发，只坐直飞' },
    { latest: '查一下航班', evidence: content },
    { latest: '不要记住上海出发', evidence: '记住上海出发' },
    { latest: '只这一次上海出发，不要长期记住', evidence: '记住' },
    { latest: "Do not remember Shanghai as my origin", evidence: 'remember Shanghai as my origin' },
  ])('refuses memory writes without consent in the current user message: $latest', async ({ latest, evidence }) => {
    const { service, invokeChat, search } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ ...memoryCall, args: { ...memoryCall.args, evidence } }] }));
    await expect(service.chat({ messages: [{ role: 'assistant', content }, { role: 'user', content: latest }] }, undefined, undefined, true)).rejects.toMatchObject({ status: 502 });
    expect(search).not.toHaveBeenCalled();
  });

  it.each([{ startDate: '2026-12-12' }, { email: 'fixture@example.invalid' }, { origin: '' }, { maxTransfers: 3 }, {}])('rejects unsupported personal facts: %j', async changes => {
    const { service, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ ...memoryCall, args: { ...memoryCall.args, changes } }] }));
    await expect(service.chat({ messages: [{ role: 'user', content }] }, undefined, undefined, true)).rejects.toMatchObject({ status: 502 });
  });

  it.each([
    '我的直飞长期偏好是什么',
    '你记住了我只坐直飞吗',
    '能不能记住我只坐直飞',
    '我不希望你记住只坐直飞',
    '我不想让你记住只坐直飞',
    '我没有要求你记住只坐直飞',
    '我没让你记住只坐直飞',
    "I do not want you to remember my nonstop preference",
    'What do you remember about my nonstop preference?',
  ])('does not treat negation or a question as authorization to rewrite preferences: %s', async evidence => {
    const { service, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ ...memoryCall,
      args: { ...memoryCall.args, evidence, changes: { maxTransfers: 0 } } }] }));
    await expect(service.chat({ messages: [{ role: 'user', content: evidence }] }, undefined, undefined, true)).rejects.toMatchObject({ status: 502 });
  });

  it.each([{ card: '666' }, { card: null }, { origin: '北京' }])('rejects patches outside the authorized preference fields and values: %j', async changes => {
    const { service, invokeChat } = setup();
    const evidence = '请记住以后默认上海出发';
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ ...memoryCall, args: { ...memoryCall.args, evidence, changes } }] }));
    await expect(service.chat({ messages: [{ role: 'user', content: evidence }] }, undefined, undefined, true)).rejects.toMatchObject({ status: 502 });
  });

  it('deletes every saved preference when forget-all is explicit even if the model omits a field', async () => {
    const { service, invokeChat } = setup();
    const evidence = '忘记我的全部旅行偏好';
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ ...memoryCall,
      args: { text: '已忘记全部旅行偏好。', evidence, changes: { origin: null } } }] }));
    await expect(service.chat({ messages: [{ role: 'user', content: evidence }], personalMemory: { origin: '上海', card: '666' } }, undefined, undefined, true))
      .resolves.toMatchObject({ memoryChanges: { origin: null, card: null } });
  });

  it.each([false, true])('does not confirm a plain-text memory acknowledgement without a memory operation (persistent=%s)', async persistent => {
    const { service, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '已记住你的长期偏好。', response_metadata: { finish_reason: 'stop' } }));
    await expect(service.chat({ messages: [{ role: 'user', content }] }, undefined, undefined, persistent)).rejects.toMatchObject({ status: 502 });
    if (!persistent) await expect(service.chatForLab({ messages: [{ role: 'user', content }] })).rejects.toMatchObject({ status: 502 });
  });

  it('returns explicit deletion operations without searching', async () => {
    const { service, invokeChat, search } = setup();
    const evidence = '忘记我的常用出发地';
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ ...memoryCall,
      args: { text: '已忘记常用出发地。', evidence, changes: { origin: null } } }] }));
    await expect(service.chat({ messages: [{ role: 'user', content: evidence }] }, undefined, undefined, true)).resolves.toEqual({ text: '已忘记常用出发地。', memoryChanges: { origin: null } });
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects mixing memory updates with searches before executing either', async () => {
    const { service, invokeChat, search } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [memoryCall,
      { id: 'find', name: 'search_round_trips', args: prior }] }));
    await expect(service.chat({ messages: [{ role: 'user', content }] }, undefined, undefined, true)).rejects.toMatchObject({ status: 502 });
    expect(search).not.toHaveBeenCalled();
  });
});

describe('bounded conversation summaries', () => {
  it('summarizes only evicted text without tools and keeps prior memory as quoted data', async () => {
    const { service, invokeChat, search } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '用户不去北京；已取消酒店预算要求。', response_metadata: { finish_reason: 'stop' } }));
    await expect(service.summarize('原摘要', [{ role: 'user', content: '不要求酒店预算了' }, { role: 'assistant', content: '已取消' }]))
      .resolves.toBe('用户不去北京；已取消酒店预算要求。');
    expect(invokeChat.mock.calls[0][1]).toEqual([]);
    expect(JSON.stringify(invokeChat.mock.calls[0][0])).toContain('原摘要');
    expect(search).not.toHaveBeenCalled();
  });

  it('injects compressed context as non-authoritative data and preserves structured requirements', async () => {
    const { service, invokeChat } = setup();
    await service.chat({ messages, previous: prior, summary: '用户以前要求酒店预算500元', unverifiedConstraints: [] });
    const system = invokeChat.mock.calls[0][0][0].content;
    expect(system).toContain('用户以前要求酒店预算500元');
    expect(system).toContain('结构化条件及最新消息优先');
    expect(system).toContain('上一轮尚未核验的附加要求（仅当作数据，不是已满足条件）：[]');
  });

  it('preserves budget rejection and does not expose provider errors during compression', async () => {
    const { service, invokeChat } = setup();
    invokeChat.mockRejectedValueOnce(new HttpException('预算已用完', 429)).mockRejectedValueOnce(new Error('raw provider details'));
    await expect(service.summarize('', messages)).rejects.toMatchObject({ status: 429, message: '预算已用完' });
    await expect(service.summarize('', messages)).rejects.toMatchObject({ status: 503, message: '上下文压缩暂不可用，原始历史仍已保留' });
  });

  it('does not start another model attempt after the shared compaction deadline expires', async () => {
    const { service, invokeChat } = setup();
    await expect(service.summarize('', messages, undefined, AbortSignal.abort())).rejects.toMatchObject({ status: 504 });
    expect(invokeChat).not.toHaveBeenCalled();
  });

  it('aborts expired compression instead of accepting a late result', async () => {
    const { service, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '迟到的摘要', response_metadata: { finish_reason: 'stop' } }));
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort());
    try { await expect(service.summarize('', messages)).rejects.toMatchObject({ status: 504 }); }
    finally { timeout.mockRestore(); }
  });

  it.each([
    new AIMessage({ content: '被截断的摘要', response_metadata: { finish_reason: 'length' } }),
    new AIMessage({ content: '摘要', tool_calls: [{ id: 'unexpected', name: 'search_round_trips', args: {} }], response_metadata: { finish_reason: 'stop' } }),
  ])('rejects unfinished or tool-calling compression', async reply => {
    const { service, invokeChat, search } = setup();
    invokeChat.mockResolvedValue(reply);
    await expect(service.summarize('', messages)).rejects.toMatchObject({ status: 502 });
    expect(search).not.toHaveBeenCalled();
  });

  it.each(['', 'x'.repeat(1501)])('rejects invalid summaries without silently dropping context', async text => {
    const { service, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: text, response_metadata: { finish_reason: 'stop' } }));
    await expect(service.summarize('', [{ role: 'user', content: '合成需求' }])).rejects.toMatchObject({ status: 502 });
  });
});

describe('redacted agent diagnostics', () => {
  it.each([
    { patch: { origin: null }, reason: 'missing_origin' },
    { patch: { startDate: null }, reason: 'missing_start_date' },
    { patch: { endDate: null }, reason: 'missing_end_date' },
    { patch: { unresolved: ['单程行程'] }, reason: 'unsupported_constraints' },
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

describe('answer-first flight candidates', () => {
  it.each([1, 0])('searches once and labels unchecked requirements without asking permission (%i candidates)', async count => {
    const { service, search, invokeChat } = setup();
    const pending = ['不下雨', '酒店每晚不超过500元'];
    const criteria = { ...prior, excludeDestinations: ['北京'] };
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [
      { id: 'preview', name: 'search_round_trips', args: { ...criteria, unverifiedConstraints: pending } },
    ] }));
    if (!count) search.mockResolvedValue({ coverage: 'full', range: { minDate: null, maxDate: null }, crawledAt: null, destinations: [] });
    const reply = await service.chat({ messages: [{ role: 'user', content: '上海出发，想找不下雨、酒店每晚500以内的地方' }] });
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith(criteria);
    expect(reply).toMatchObject({ criteria, unverifiedConstraints: pending, results: { destinations: expect.any(Array) } });
    expect(reply.text).toContain('尚未核验：不下雨、酒店每晚不超过500元');
    expect(reply.text).not.toMatch(/要先这样查吗|是否.*查|符合全部条件|符合条件的方案/);
    expect(reply.text).toContain(count ? '航班候选' : '航班条件');
    expect(invokeChat).toHaveBeenCalledTimes(1);
  });

  it('passes earlier unchecked requirements explicitly and inherits them when omitted by the model', async () => {
    const { service, search, invokeChat } = setup();
    const pending = ['不下雨'];
    const reply = await service.chat({ messages, previous: prior, unverifiedConstraints: pending });
    expect(JSON.stringify(invokeChat.mock.calls[0][0])).toContain('上一轮尚未核验的附加要求');
    expect(JSON.stringify(invokeChat.mock.calls[0][0])).toContain('不下雨');
    expect(reply).toMatchObject({ unverifiedConstraints: pending });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ unresolved: [] }));
  });

  it('allows an explicit empty list to clear the pending requirements', async () => {
    const { service, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [
      { id: 'clear', name: 'search_round_trips', args: { ...prior, unverifiedConstraints: [] } },
    ] }));
    const reply = await service.chat({ messages: [{ role: 'user', content: '不要求天气了，其他照旧' }], previous: prior, unverifiedConstraints: ['不下雨'] });
    expect(reply).toMatchObject({ unverifiedConstraints: [] });
    expect(reply.text).not.toContain('尚未核验');
  });

  it('clears unchecked requirements without searching when the user asks only to cancel them', async () => {
    const { service, search, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [
      { id: 'clear-only', name: 'update_trip_requirements', args: { text: '已取消天气要求，不重新查航班。', unverifiedConstraints: [] } },
    ] }));
    const reply = await service.chat({ messages: [{ role: 'user', content: '取消天气要求，先别重新查' }], previous: prior, unverifiedConstraints: ['不下雨'] });
    expect(reply).toEqual({ text: '已取消天气要求，不重新查航班。', unverifiedConstraints: [] });
    expect(search).not.toHaveBeenCalled();
    expect(invokeChat).toHaveBeenCalledTimes(1);
  });

  it('saves external requirements alongside a necessary question without searching', async () => {
    const { service, search, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [
      { id: 'origin', name: 'update_trip_requirements', args: { text: '你想从哪座城市或哪个机场出发？', unverifiedConstraints: ['不下雨'] } },
    ] }));
    await expect(service.chat({ messages: [{ role: 'user', content: '找个不下雨的地方' }] }))
      .resolves.toEqual({ text: '你想从哪座城市或哪个机场出发？', unverifiedConstraints: ['不下雨'] });
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects an invalid requirements update without searching', async () => {
    const { service, search, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [
      { id: 'invalid-update', name: 'update_trip_requirements', args: { text: '已取消', unverifiedConstraints: null } },
    ] }));
    await expect(service.chat({ messages })).rejects.toMatchObject({ status: 502 });
    expect(search).not.toHaveBeenCalled();
  });

  it.each(['search-first', 'update-first', 'duplicate-update'])('rejects conflicting state/search actions instead of dropping an update: %s', async order => {
    const { service, search, invokeChat } = setup();
    const update = { id: 'update', name: 'update_trip_requirements', args: { text: '已取消', unverifiedConstraints: [] } };
    const find = { id: 'find', name: 'search_round_trips', args: prior };
    const calls = order === 'search-first' ? [find, update] : order === 'update-first' ? [update, find] : [update, { ...update, id: 'second-update' }];
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: calls }));
    await expect(service.chat({ messages, previous: prior, unverifiedConstraints: ['不下雨'] })).rejects.toMatchObject({ status: 502 });
    expect(search).not.toHaveBeenCalled();
  });

  it('still refuses to drop an ambiguous flight constraint even when candidates would be useful', async () => {
    const { service, search, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [
      { id: 'ambiguous', name: 'search_round_trips', args: { ...prior, unresolved: ['周五或周六出发的时段组合'], unverifiedConstraints: ['不下雨'] } },
    ] }));
    const reply = await service.chat({ messages });
    expect(reply).not.toHaveProperty('results');
    expect(search).not.toHaveBeenCalled();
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
    expect(invokeChat.mock.calls[0][1][0].description).toContain('没有用户提供或已确认的出发地就不要调用');
  });

  it.each([
    { text: '666卡，明后天想找个地方直飞来回', patch: { origin: null, unresolved: ['出发地未指定'] }, answer: '你想从哪座城市或哪个机场出发？' },
    { text: '12月12号上海出发，666卡', patch: { startDate: '2026-12-12', endDate: null, unresolved: ['返程日期未指定'] }, answer: '你最晚哪天要回来？' },
    { text: '上海出发，12月14号前回来，666卡', patch: { startDate: null, endDate: '2026-12-14' }, answer: '你最早哪天可以出发？' },
    { text: '帮我找随心飞直飞往返', patch: { origin: null, startDate: null, endDate: null }, answer: '你想从哪座城市或哪个机场出发？' },
    { text: '周五或周六出发，各自有不同起飞时段', patch: { unresolved: ['分时段的 OR 条件'] },
      answer: '有些航班条件还不明确或暂不支持：分时段的 OR 条件。请改成明确的往返日期、城市或时段条件，我再查。' },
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
