import { generateKeyPair, SignJWT } from 'jose';
import { regressionSubject, verifyRegressionToken } from './trip-regression';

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
