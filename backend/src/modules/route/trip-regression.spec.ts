import { generateKeyPair, SignJWT } from 'jose';
import { regressionSubject, selectRegressionWindow, TripRegressionController, verifyRegressionToken } from './trip-regression';

const now = '2026-12-04T18:05:45.000Z';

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
