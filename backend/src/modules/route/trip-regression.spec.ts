import { generateKeyPair, SignJWT } from 'jose';
import { dateRegressionCase, regressionSubject, selectRegressionWindow, TripRegressionController, verifyRegressionToken } from './trip-regression';

const now = '2026-12-04T18:05:45.000Z';

it('keeps weekend constraints when the follow-up changes only relative dates, including across New Year', () => {
  const first = dateRegressionCase('weekend', '2026-12-31T17:00:00Z');
  const follow = dateRegressionCase('relative-date', '2026-12-31T17:00:00Z');
  expect(first.text).toContain('找个周末');
  expect(first.text).not.toContain('2026');
  expect(first.criteria).toMatchObject({ startDate: '2026-12-31', endDate: '2027-01-13', departureWeekday: 5, arrivalWeekday: 0,
    departAfter: '18:00', arriveBefore: '22:00', maxLeaveDays: 0 });
  expect(follow.text).toBe('改成明天到后天，其他照旧。');
  expect(follow.criteria).toEqual({ ...first.criteria, startDate: '2027-01-01', endDate: '2027-01-02' });
});

it('checks a bounded date list for a direct 666-card trip with a late return', async () => {
  const probe = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await expect(selectRegressionWindow(now, probe)).resolves.toEqual({ startDate: '2026-12-04', endDate: '2026-12-17' });
  expect(probe.mock.calls.map(([criteria]) => [criteria.startDate, criteria.endDate])).toEqual([
    ['2026-12-06', '2026-12-13'], ['2026-12-04', '2026-12-17'],
  ]);
  expect(probe.mock.calls.every(([criteria]) => criteria.origin === '上海浦东' && criteria.card === '666'
    && criteria.maxTransfers === 0 && criteria.returnDepartAfter === '14:00')).toBe(true);
});

it('stops at the first usable window and fails distinctly if none exist', async () => {
  const first = jest.fn().mockResolvedValue(true);
  await expect(selectRegressionWindow(now, first)).resolves.toEqual({ startDate: '2026-12-06', endDate: '2026-12-13' });
  expect(first).toHaveBeenCalledTimes(1);
  const none = jest.fn().mockResolvedValue(false);
  await expect(selectRegressionWindow(now, none)).rejects.toMatchObject({ status: 422 });
  expect(none).toHaveBeenCalledTimes(2);
});

it('does not send a model turn or reserve quota when the fixture has no trips', async () => {
  const conversation = { read: jest.fn().mockResolvedValue({ turns: [] }), send: jest.fn() };
  const quota = { reserveTripRegression: jest.fn() };
  const search = jest.fn().mockResolvedValue({ destinations: [] });
  const deps = [conversation, quota, {}, {}, { search }] as unknown as ConstructorParameters<typeof TripRegressionController>;
  const controller = new TripRegressionController(...deps);
  jest.spyOn(controller as unknown as { subject: () => Promise<string> }, 'subject').mockResolvedValue('test-regression');
  await expect(controller.send({} as Parameters<typeof controller.send>[0], 'first')).rejects.toMatchObject({ status: 422 });
  expect(search).toHaveBeenCalledTimes(2);
  expect(conversation.send).not.toHaveBeenCalled();
  expect(quota.reserveTripRegression).not.toHaveBeenCalled();
});

describe('date regression journey', () => {
  const request = {} as Parameters<TripRegressionController['send']>[0];
  const weekend = dateRegressionCase('weekend', now);
  const relative = dateRegressionCase('relative-date', now);
  const fixture = { coverage: 'full', destinations: [{}] };
  const first = { message: { id: 'weekend', text: weekend.text }, reply: { criteria: weekend.criteria, results: fixture,
    text: '你没限定日期，我先按 2026-12-04 至 2026-12-17 查找（北京时间）。' } };
  function setup(turns: unknown[] = []) {
    const read = jest.fn().mockResolvedValue({ turns });
    const reserve = jest.fn().mockResolvedValue(true);
    const send = jest.fn().mockImplementation(async (_id, message, approve) => {
      await approve();
      return { message, reply: { criteria: relative.criteria, results: { ...fixture, destinations: [] }, text: '没有匹配航班' } };
    });
    const search = jest.fn().mockResolvedValue(fixture);
    const deps = [{ read, send }, { reserveTripRegression: reserve }, { runtime: async () => ({ chat: true }) },
      { enabled: () => true }, { search }] as unknown as ConstructorParameters<typeof TripRegressionController>;
    const controller = new TripRegressionController(...deps);
    jest.spyOn(controller as unknown as { subject: () => Promise<string> }, 'subject').mockResolvedValue('test-regression');
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(now) - 8 * 3_600_000);
    return { controller, send, reserve, search };
  }
  afterEach(() => jest.restoreAllMocks());

  it('rejects a follow-up without a weekend checkpoint and prevents mixing suites', async () => {
    const { controller, search, send } = setup();
    await expect(controller.send(request, 'relative-date')).rejects.toMatchObject({ status: 409 });
    await expect(setup([first]).controller.send(request, 'first')).rejects.toMatchObject({ status: 409 });
    expect(search).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not spend a model turn when a weekend fixture is missing', async () => {
    const { controller, send, reserve, search } = setup();
    search.mockResolvedValue({ ...fixture, destinations: [] });
    await expect(controller.send(request, 'weekend')).rejects.toMatchObject({ status: 422 });
    expect(send).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });

  it('accepts only a genuine zero-result search with the original constraints', async () => {
    const { controller, send, search, reserve } = setup([first]);
    search.mockResolvedValue({ ...fixture, destinations: [] });
    await expect(controller.send(request, 'relative-date')).resolves.toMatchObject({ cardCount: 0, coverage: 'full' });
    expect(search).toHaveBeenCalledWith(relative.criteria);
    expect(send).toHaveBeenCalledWith('test-regression', { id: 'relative-date', text: relative.text }, expect.any(Function));
    expect(reserve).toHaveBeenCalledTimes(1);
    send.mockResolvedValue({ reply: { criteria: relative.criteria, text: '没有航班' } });
    await expect(controller.send(request, 'relative-date')).rejects.toMatchObject({ status: 409 });
    send.mockResolvedValue({ reply: { criteria: { ...relative.criteria, arrivalWeekday: null }, results: { ...fixture, destinations: [] } } });
    await expect(controller.send(request, 'relative-date')).rejects.toMatchObject({ status: 409 });
    search.mockResolvedValue({ coverage: 'none', destinations: [] });
    await expect(controller.send(request, 'relative-date')).rejects.toMatchObject({ status: 422 });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('revalidates a replay without paying again and refuses a first turn without disclosure', async () => {
    const { controller, send, reserve } = setup([first]);
    await expect(controller.send(request, 'weekend')).resolves.toMatchObject({ cardCount: 1 });
    const bad = { ...first, reply: { ...first.reply, text: '找到一个方案' } };
    await expect(setup([bad]).controller.send(request, 'weekend')).rejects.toMatchObject({ status: 409 });
    await expect(setup([bad]).controller.send(request, 'relative-date')).rejects.toMatchObject({ status: 409 });
    expect(send).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });
});

it('accepts only a signed token for the exact main-branch workflow and audience', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const claims = { repository_id: '1185061458', repository_owner_id: '18550990', ref: 'refs/heads/main', event_name: 'workflow_dispatch',
    workflow_ref: 'advence-liz/flight-crawler/.github/workflows/trip-regression.yml@refs/heads/main', run_id: '42', run_attempt: '1' };
  const make = (patch = {}, audience = 'flight-crawler:trip-regression', expiry = '5m') => new SignJWT({ ...claims, ...patch })
    .setProtectedHeader({ alg: 'RS256' }).setIssuer('https://token.actions.githubusercontent.com')
    .setAudience(audience).setIssuedAt().setExpirationTime(expiry).sign(privateKey);
  const check = async (token: string) => regressionSubject(await verifyRegressionToken(token, async () => publicKey));
  await expect(check(await make())).resolves.toBe('trip-regression:42:1');
  for (const patch of [{ ref: 'refs/heads/test' }, { repository_id: '99' }, { repository_owner_id: '99' },
    { workflow_ref: 'other.yml' }, { event_name: 'pull_request_target' }, { run_id: '../user' }]) {
    await expect(check(await make(patch))).rejects.toThrow();
  }
  await expect(check(await make({}, 'another-service'))).rejects.toThrow();
  await expect(check(await make({}, undefined, '-2m'))).rejects.toThrow();
  const foreign = await generateKeyPair('RS256');
  await expect(verifyRegressionToken(await make(), async () => foreign.publicKey)).rejects.toThrow();
});
