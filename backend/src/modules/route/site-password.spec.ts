import { createRequire } from 'node:module';
import { join } from 'node:path';
import { FlightMcpQuota } from './flight-mcp-quota';
import { SiteAuthService } from './site-auth.service';
import type { Request } from 'express';

const load = createRequire(__filename);

describe('password identity boundaries', () => {
  it('advertises password only with a configured runtime', () => {
    const auth = new SiteAuthService({} as FlightMcpQuota);
    expect(auth.status()).toEqual({ email: false, github: false, google: false, password: false });
    Reflect.set(auth, 'config', { origin: 'https://example.test' });
    expect(auth.status().password).toBe(false);
    Reflect.set(auth, 'runtime', {});
    expect(auth.status().password).toBe(true);
  });
  it('never grants admin to an unverified login identifier', async () => {
    const old = process.env.SITE_ADMIN_EMAIL;
    process.env.SITE_ADMIN_EMAIL = 'admin@example.test';
    try {
      const auth = new SiteAuthService({ siteUser: async () => ({ id: 'new-quota', active: true }) } as unknown as FlightMcpQuota);
      Reflect.set(auth, 'runtime', { session: async () => ({ id: 'credential', email: 'admin@example.test', name: 'Admin', emailVerified: false }) });
      expect((await auth.user({ headers: { cookie: 'genuine' } } as Request)).isAdmin).toBe(false);
    } finally { if (old === undefined) delete process.env.SITE_ADMIN_EMAIL; else process.env.SITE_ADMIN_EMAIL = old; }
  });
  it('creates independent unverified quota identity without email conflict merging', async () => {
    const quota = new FlightMcpQuota();
    const queries: { sql: string; params: unknown[] }[] = [];
    Reflect.set(quota, 'query', async (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      return { rows: queries.length === 1 ? [] : [{ id: 'independent', active: true }], rowCount: 1 };
    });
    await quota.siteUser({ id: 'credential', email: 'invited@example.test', name: 'New', emailVerified: false });
    expect(queries[1].params).toContain(null);
    expect(queries[1].sql).not.toContain('ON CONFLICT (login_email)');
  });
});

describe('recovery primitives', () => {
  it('issues five independent 128-bit codes, storing only domain-separated HMAC', () => {
    const { recoverySet } = load(join(__dirname, '../../../auth/site-password.cjs'));
    const result = recoverySet('s'.repeat(32));
    expect(result.codes).toHaveLength(5);
    expect(new Set(result.codes).size).toBe(5);
    for (const code of result.codes) expect(code).toMatch(/^[0-9a-f]{32}$/);
    for (const digest of result.hashes) expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(result.hashes).not.toEqual(result.codes);
  });
});
