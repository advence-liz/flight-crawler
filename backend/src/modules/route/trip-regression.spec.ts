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
      { enabled: () => true, withRegressionSource: <T>(run: () => T) => run() }, { search }] as unknown as ConstructorParameters<typeof TripRegressionController>;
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

describe('answer-first production regression journey', () => {
  const request = {} as Parameters<TripRegressionController['send']>[0];
  const pending = ['不下雨', '酒店每晚不超过500元'];
  const criteria = { origin: '上海浦东', destination: null, startDate: '2026-12-06', endDate: '2026-12-13', card: '666', maxTransfers: 0,
    maxLeaveDays: null, minStayHours: null, maxStayHours: null, departureWeekday: null, arrivalWeekday: null, departAfter: null, arriveBefore: null, unresolved: [] };
  const results = { coverage: 'full', destinations: [{ bestOutbound: { segments: [{}] }, bestReturn: { segments: [{ departureTime: '2026-12-12T14:10:00.000Z' }] } }] };
  const first = { message: { id: 'candidates', text: '查上海浦东出发，整趟行程在 2026-12-06 至 2026-12-13 内，直飞往返，目的地不限，用666权益卡。希望不下雨，酒店每晚不超过500元。' },
    reply: { criteria, results, unverifiedConstraints: pending, text: '尚未核验：不下雨、酒店每晚不超过500元；航班候选。' } };
  const follow = { message: { id: 'candidate-follow-up', text: '其他条件不变，只筛选返程 14:00 后起飞的航班。' },
    reply: { ...first.reply, criteria: { ...criteria, returnDepartAfter: '14:00' } } };
  function setup(turns: unknown[] = []) {
    const reserve = jest.fn().mockResolvedValue(true);
    const send = jest.fn().mockImplementation(async (_id, message, approve) => { await approve(); return { ...first, message }; });
    const search = jest.fn().mockResolvedValue(results);
    const deps = [{ read: async () => ({ turns }), send }, { reserveTripRegression: reserve }, { runtime: async () => ({ chat: true }) },
      { enabled: () => true, withRegressionSource: <T>(run: () => T) => run() }, { search }] as unknown as ConstructorParameters<typeof TripRegressionController>;
    const controller = new TripRegressionController(...deps);
    jest.spyOn(controller as unknown as { subject: () => Promise<string> }, 'subject').mockResolvedValue('test-regression');
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(now) - 8 * 3_600_000);
    return { controller, reserve, send, search };
  }
  afterEach(() => jest.restoreAllMocks());

  it('requests fixed unchecked requirements, checks candidates and never accepts caller prompts', async () => {
    const { controller, send, reserve } = setup();
    await expect(controller.send(request, 'candidates')).resolves.toMatchObject({ unverifiedConstraints: pending, coverage: 'full', results: expect.any(Array) });
    expect(send.mock.calls[0][1].text).toMatch(/不下雨.*酒店.*500/);
    expect(reserve).toHaveBeenCalledTimes(1);
    await expect(controller.send(request, 'arbitrary-prompt')).rejects.toMatchObject({ status: 409 });
  });

  it('fails before spending quota when no snapshot fixture exists', async () => {
    const { controller, send, search, reserve } = setup();
    search.mockResolvedValue({ destinations: [] });
    await expect(controller.send(request, 'candidates')).rejects.toMatchObject({ status: 422 });
    expect(send).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });

  it('checks all flight conditions and unchecked requirements on the follow-up', async () => {
    const { controller, send } = setup([first]);
    send.mockResolvedValue(follow);
    await expect(controller.send(request, 'candidate-follow-up')).resolves.toHaveProperty('criteria.returnDepartAfter', '14:00');
    for (const reply of [{ ...follow.reply, unverifiedConstraints: [] }, { ...follow.reply, criteria: { ...follow.reply.criteria, card: null } },
      { ...follow.reply, text: '找到符合全部条件的方案' }]) {
      send.mockResolvedValue({ ...follow, reply });
      await expect(controller.send(request, 'candidate-follow-up')).rejects.toMatchObject({ status: 409 });
    }
  });

  it('requires both earlier turns, then verifies cancellation without a search', async () => {
    await expect(setup([first]).controller.send(request, 'clear-requirements')).rejects.toMatchObject({ status: 409 });
    const { controller, send, search } = setup([first, follow]);
    send.mockResolvedValue({ reply: { text: '已取消，不重查', unverifiedConstraints: [] } });
    await expect(controller.send(request, 'clear-requirements')).resolves.toEqual({ cleared: true });
    expect(search).not.toHaveBeenCalled();
    send.mockResolvedValue({ reply: { ...first.reply, unverifiedConstraints: [] } });
    await expect(controller.send(request, 'clear-requirements')).rejects.toMatchObject({ status: 409 });
  });

  it('rechecks a saved candidate without spending a second model turn', async () => {
    const { controller, send, reserve } = setup([first]);
    await expect(controller.send(request, 'candidates')).resolves.toHaveProperty('unverifiedConstraints', pending);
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
