import { AiTripService } from './ai-trip.service';
import { TripLab } from './trip-lab';

const input = { origin: '上海浦东', destination: '长沙', startDate: '2099-01-01', endDate: '2099-01-05', card: '666', returnDepartAfter: '14:00' };
const fixture = (coverage: 'none' | 'partial' | 'full', destinations: unknown[] = []) => {
  const search = jest.fn().mockResolvedValue({ coverage, destinations, range: { minDate: null, maxDate: null }, crawledAt: null });
  return { search, lab: new TripLab({ searchCandidates: search } as unknown as AiTripService) };
};

test('normalizes once, searches with all supplied constraints, and ranks matches without a model', async () => {
  const { lab, search } = fixture('partial', [{ city: '广州', leaveDays: 2, travelMinutes: 60 }, { city: '长沙', leaveDays: 0, travelMinutes: 150 }]);
  const reply = await lab.plan(input);
  expect(search).toHaveBeenCalledTimes(1);
  expect(search).toHaveBeenCalledWith(expect.objectContaining({ ...input, maxTransfers: 0, unresolved: [] }));
  expect(reply.steps).toEqual(['prepare', 'search', 'rank']);
  expect(reply.outcome).toBe('matches');
  expect(reply.results?.destinations.map(x => x.city)).toEqual(['长沙', '广州']);
  expect(reply.results?.coverage).toBe('partial');
});

test.each([['none', 'outside_coverage'], ['full', 'no_matches']] as const)('routes %s to %s without relaxing constraints', async (coverage, expected) => {
  const { lab, search } = fixture(coverage);
  const reply = await lab.plan(input);
  expect(reply.outcome).toBe(expected);
  expect(reply.steps).toEqual(['prepare', 'search', expected]);
  expect(search).toHaveBeenCalledTimes(1);
});

test('rejects malformed or reversed date/time constraints before searching', async () => {
  const { lab, search } = fixture('full');
  await expect(lab.plan({ ...input, endDate: '2098-01-01' })).rejects.toThrow();
  await expect(lab.plan({ ...input, returnDepartAfter: '25:00' })).rejects.toThrow();
  expect(search).not.toHaveBeenCalled();
});


test('both strategies receive candidates beyond the previous top three', async () => {
  const { lab } = fixture('full', [
    { city: '甲', leaveDays: 0, travelMinutes: 100, stayMinutes: 10 },
    { city: '乙', leaveDays: 2, travelMinutes: 10, stayMinutes: 500 },
    { city: '丙', leaveDays: 1, travelMinutes: 30, stayMinutes: 40 },
    { city: '丁', leaveDays: 0, travelMinutes: 20, stayMinutes: 60 },
  ]);
  const reply = await lab.plan(input);
  expect(reply.candidateCount).toBe(4);
  expect(reply.results.destinations.map(x => x.city)).toEqual(['丁', '甲', '丙']);
  expect(reply.baseline.destinations.map(x => x.city)).toEqual(['甲', '乙', '丁']);
  expect(reply.searchMs).toBeGreaterThanOrEqual(0);
});
