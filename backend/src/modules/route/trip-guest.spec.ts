import { createHmac, randomUUID } from 'node:crypto';
import {
  GUEST_COOKIE, GUEST_COOKIE_MAX_AGE_SECONDS, GUEST_COOKIE_PATH, assertGuestOrigin, guestConfig, guestIpHash,
  guestOwner, requireGuestConfig, resolveGuest,
} from './trip-guest';

const secret = 'guest-test-secret-'.padEnd(48, 'x');
const origin = 'https://flight.example.test';
const request = (cookie?: string, ip = '203.0.113.10') => ({
  headers: cookie ? { cookie } : {},
  ip,
  socket: { remoteAddress: ip },
}) as never;

describe('anonymous guest configuration and signed identity', () => {
  const old = process.env;
  afterEach(() => { process.env = old; });

  it('is disabled without the website auth boundary or valid origin, and allows local HTTP only outside production', () => {
    process.env = { ...old, SITE_AUTH_ENABLED: 'true', SITE_AUTH_SECRET: secret, SITE_AUTH_ORIGIN: origin, NODE_ENV: 'test' };
    expect(guestConfig()).toEqual({ origin, secret, secure: true });
    expect(guestConfig({ ...process.env, SITE_AUTH_ENABLED: 'false' })).toBeUndefined();
    expect(guestConfig({ ...process.env, SITE_AUTH_SECRET: 'short' })).toBeUndefined();
    expect(guestConfig({ ...process.env, SITE_AUTH_ORIGIN: `${origin}/path` })).toBeUndefined();
    expect(guestConfig({ ...process.env, SITE_AUTH_ORIGIN: 'http://flight.example.test' })).toBeUndefined();
    expect(guestConfig({ ...process.env, SITE_AUTH_ORIGIN: 'http://127.0.0.1:5173' })).toEqual({ origin: 'http://127.0.0.1:5173', secret, secure: false });
    expect(guestConfig({ ...process.env, NODE_ENV: 'production', SITE_AUTH_ORIGIN: 'http://127.0.0.1:5173' })).toBeUndefined();
    expect(() => requireGuestConfig({ ...process.env, SITE_AUTH_ENABLED: 'false' })).toThrow('游客体验未启用');
  });

  it('issues an HttpOnly signed anonymous cookie and accepts only its untampered value', () => {
    const env = { ...old, SITE_AUTH_ENABLED: 'true', SITE_AUTH_SECRET: secret, SITE_AUTH_ORIGIN: origin, NODE_ENV: 'test' };
    const first = resolveGuest(request(), env);
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.cookie).toContain(`${GUEST_COOKIE}=${first.id}.`);
    expect(first.cookie).toContain(`Path=${GUEST_COOKIE_PATH}`);
    expect(first.cookie).toContain('HttpOnly; SameSite=Lax');
    expect(first.cookie).toContain(`Max-Age=${GUEST_COOKIE_MAX_AGE_SECONDS}`);
    expect(first.cookie).toContain('; Secure');
    const token = first.cookie!.match(new RegExp(`${GUEST_COOKIE}=([^;]+)`))![1];
    const resumed = resolveGuest(request(`${GUEST_COOKIE}=${token}`), env);
    expect(resumed.id).toBe(first.id);
    expect(resumed.cookie).toBeUndefined();
    const [id, signature] = token.split('.');
    const tampered = `${id}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`;
    expect(resolveGuest(request(`${GUEST_COOKIE}=${tampered}`), env).id).not.toBe(first.id);
    expect(resolveGuest(request(`${GUEST_COOKIE}=${id}.${'0'.repeat(signature.length)}`), env).id).not.toBe(first.id);
    expect(() => resolveGuest(request(), { ...env, SITE_AUTH_ENABLED: 'false' })).toThrow('游客体验未启用');
  });

  it('rejects cross-origin writes and hashes the client address without storing the raw IP', () => {
    const env = { ...old, SITE_AUTH_ENABLED: 'true', SITE_AUTH_SECRET: secret, SITE_AUTH_ORIGIN: origin, NODE_ENV: 'test' };
    const config = guestConfig(env)!;
    expect(() => assertGuestOrigin(request(), config)).toThrow('请求来源无效');
    expect(() => assertGuestOrigin({ headers: { origin: 'https://evil.example.test' }, ip: '1.1.1.1', socket: {} } as never, config)).toThrow('请求来源无效');
    expect(() => assertGuestOrigin({ headers: { origin }, ip: '203.0.113.10', socket: {} } as never, config)).not.toThrow();
    const hash = guestIpHash(request(undefined, '203.0.113.10'), config);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain('203.0.113.10');
    expect(guestIpHash(request(undefined, '203.0.113.10'), config)).toBe(hash);
    expect(guestIpHash(request(undefined, '203.0.113.11'), config)).not.toBe(hash);
    expect(guestIpHash(request(undefined, '203.0.113.10'), { ...config, secret: 'another-secret-'.padEnd(48, 'y') })).not.toBe(hash);
  });

  it('derives the guest owner namespace and signing context separately from account ids', () => {
    const id = randomUUID();
    expect(guestOwner(id)).toBe(`guest:${id}`);
    const signature = createHmac('sha256', createHmac('sha256', secret).update('suixinfei-trip-guest-cookie-v1').digest())
      .update(id).digest('base64url');
    const env = { ...old, SITE_AUTH_ENABLED: 'true', SITE_AUTH_SECRET: secret, SITE_AUTH_ORIGIN: origin, NODE_ENV: 'test' };
    expect(resolveGuest(request(`${GUEST_COOKIE}=${id}.${signature}`), env).id).toBe(id);
    expect(GUEST_COOKIE).toBe('sx_trip_guest');
  });
});
