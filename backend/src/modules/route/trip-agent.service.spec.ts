import { AIMessage } from '@langchain/core/messages';
import { TripAgentService } from './trip-agent.service';
import { AiTripService } from './ai-trip.service';
import { DeepSeekTripModel } from './deepseek-trip-model';

const prior = {
  origin: '上海', destination: null, startDate: '2026-12-01', endDate: '2026-12-25',
  card: '666', maxTransfers: 0, maxLeaveDays: 0, minStayHours: 30, maxStayHours: null,
  departureWeekday: 5, arrivalWeekday: 0, departAfter: '18:00', arriveBefore: '22:00', unresolved: [],
};
const messages = [{ role: 'user', content: '不去北京，其他条件不变' }];

function setup() {
  const invokeChat = jest.fn().mockResolvedValue(new AIMessage({ content: '', tool_calls: [
    { id: 'search-1', name: 'search_round_trips', args: { ...prior, excludeDestinations: ['北京'] } },
  ] }));
  const search = jest.fn().mockResolvedValue({ coverage: 'full', crawledAt: null,
    range: { minDate: '2026-12-01', maxDate: '2026-12-25' },
    destinations: [{ city: '长沙', departDate: '2026-12-11', returnDate: '2026-12-13',
      stayMinutes: 1920, leaveDays: 0, travelMinutes: 240 }],
  });
  const model = { enabled: () => true, invokeChat };
  const service = new TripAgentService(searchAdapter(search), model as unknown as DeepSeekTripModel);
  return { service, search, invokeChat };
}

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
  });

  it('accepts DeepSeek null for an unused destination exclusion', async () => {
    const { service, search, invokeChat } = setup();
    invokeChat.mockResolvedValue(new AIMessage({ content: '', tool_calls: [{ id: 'search-1', name: 'search_round_trips',
      args: { ...prior, excludeDestinations: null, returnDepartAfter: null } }] }));
    await expect(service.chat({ messages })).resolves.toHaveProperty('results');
    expect(search).toHaveBeenCalledTimes(1);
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
