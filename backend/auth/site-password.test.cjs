// Native Node runs the installed ESM BetterAuth bridge; Jest's require shim cannot.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const { Pool } = require('pg');
const express = require('express');
const { buildSiteAuth } = require('./site-auth.cjs');
const { passwordRuntime } = require('./site-password.cjs');

const database = process.env.TEST_TRIP_AI_DATABASE_URL;
if (database) {
  const url = new URL(database);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/flight_regression_test' && !url.search,
    'Only the dedicated loopback regression database is authorized');
}
const realFetch = global.fetch;
const cookie = response => response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
const delayBarrier = () => {
  let release, entered;
  const wait = new Promise(resolve => { release = resolve; });
  const reached = new Promise(resolve => { entered = resolve; });
  return { release, entered, wait, reached };
};

describe('password real APIs and distributed reset fences', { skip: !database, concurrency: false }, () => {
  let pool, runtime, other, server, origin, access, scoped, lane;
  const schema = `password_${randomBytes(8).toString('hex')}`;
  const secret = randomBytes(32).toString('hex');
  const password = 'long-password-12345';
  const replacement = 'replacement-password-6789';
  let serial = 0;
  const email = () => `native-${++serial}@example.test`;
  const post = (path, body, cookies, headers = {}) => realFetch(`${origin}/api/auth${path}`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...(cookies && { cookie: cookies }), ...headers },
    body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(30000),
  });
  const get = (path, cookies) => realFetch(`${origin}/api/auth${path}`, { headers: cookies ? { cookie: cookies } : {}, redirect: 'manual' });
  async function signup(address = email()) {
    const response = await post('/sign-up/email', { email: address, password, name: 'Native' });
    assert.equal(response.status, 200, await response.clone().text());
    const data = await response.json();
    assert.deepEqual(Object.keys(data).sort(), ['ok', 'recoveryCodes']);
    assert.equal(data.recoveryCodes.length, 5);
    assert.equal(response.headers.get('set-auth-token'), null);
    const cookies = cookie(response);
    assert.match(response.headers.get('set-cookie'), /HttpOnly/i);
    assert.doesNotMatch(response.headers.get('set-cookie'), /Domain=/i);
    const identity = await runtime.session({ cookie: cookies });
    assert.equal(identity.email, address);
    assert.equal(identity.emailVerified, false);
    await access.siteUser(identity);
    return { address, cookies, codes: data.recoveryCodes, identity };
  }
  before(async () => {
    pool = new Pool({ connectionString: database });
    await pool.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(database);
    url.searchParams.set('options', `-c search_path=${schema}`);
    scoped = url.href;
    const queryPool = new Pool({ connectionString: scoped });
    access = {
      isEmailInvited: async () => false,
      reserveEmail: async () => false,
      siteUser: async identity => {
        const existing = (await queryPool.query('SELECT *, token_hash IS NOT NULL AS "hasToken" FROM flight_mcp_users WHERE site_user_id = $1', [identity.id])).rows[0];
        if (existing) return existing;
        const result = await queryPool.query(`INSERT INTO flight_mcp_users(id, name, login_email, site_user_id)
          VALUES ($1, $2, $3, $4) ON CONFLICT(site_user_id) DO UPDATE SET site_user_id = EXCLUDED.site_user_id RETURNING *`,
        [randomUUID(), identity.name, identity.emailVerified ? identity.email : null, identity.id]);
        return result.rows[0];
      }, close: () => queryPool.end(),
    };
    await queryPool.query(`CREATE TABLE flight_mcp_users(id uuid PRIMARY KEY, name text, login_email text UNIQUE,
      site_user_id text UNIQUE, active boolean DEFAULT true, token_hash text);
      CREATE TABLE business_history(user_id text PRIMARY KEY, plan text, usage integer);`);
    const app = express();
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${server.address().port}`;
    const config = { origin, databaseUrl: scoped, secret, github: { clientId: 'local-fixture', clientSecret: 'local-fixture-secret' },
      google: { clientId: 'local-google-fixture', clientSecret: 'local-google-fixture-secret' }, emailDayLimit: 0 };
    runtime = buildSiteAuth(config, access);
    other = buildSiteAuth(config, access);
    let requestNumber = 0;
    app.use((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      (++requestNumber % 2 ? runtime : other).handle(req, res).catch(error => {
        // Only fixture error type/code and source locations, never parameters or credentials.
        console.error('Native auth failure', error.name, error.code || '',
          String(error.stack).split('\n').slice(1).filter(line => /site-(?:auth|password)\.cjs:\d/.test(line)).join('\n'));
        if (!res.headersSent) res.status(503).json({ message: 'Unavailable' });
      });
    });
    // Bootstrap real SDK migrations through the public boundary.
    assert.equal((await get('/password/proof')).status, 200);
    lane = passwordRuntime(config, {}, access, () => null);
  });
  beforeEach(async () => {
    global.fetch = realFetch;
    await pool.query(`TRUNCATE ${schema}.flight_password_limits, ${schema}."rateLimit"`);
  });
  after(async () => {
    global.fetch = realFetch;
    await Promise.all([runtime?.close(), other?.close(), access?.close(), lane?.close()]);
    if (server) await new Promise(resolve => server.close(resolve));
    if (pool) { await pool.query(`DROP SCHEMA ${schema} CASCADE`); await pool.end(); }
  });

  it('signup/login use genuine HttpOnly sessions, expose no tokens and reject duplicate identity claims', async () => {
    const user = await signup();
    const login = await post('/sign-in/email', { email: user.address, password });
    assert.equal(login.status, 200);
    assert.deepEqual(await login.json(), { ok: true });
    assert.equal((await runtime.session({ cookie: cookie(login) })).id, user.identity.id);
    assert.equal((await post('/sign-up/email', { email: user.address, password, name: 'Other' })).status, 400);
    const stored = await pool.query(`SELECT code_hash FROM ${schema}.flight_password_codes WHERE user_id = $1`, [user.identity.id]);
    assert.equal(stored.rowCount, 5);
    assert.ok(stored.rows.every(row => /^[0-9a-f]{64}$/.test(row.code_hash) && !user.codes.includes(row.code_hash)));
  });

  it('does not apply one account limit to unrelated users sharing a connection address', async () => {
    // The TCP peer can be a shared reverse proxy; identity limits must remain separate.
    for (let index = 0; index < 13; index++) {
      const user = await signup();
      const rotated = await post('/password/recovery-codes', { password }, user.cookies);
      assert.equal(rotated.status, 200, 'Recovery-code limits must also stay per identity');
      await rotated.body.cancel();
    }
  });

  it('blocks alternate SDK routes, wrong Origin, Bearer mixing and unbounded passwords', async () => {
    for (const path of ['/reset-password', '/request-password-reset', '/change-password', '/set-password', '/link-social', '/sign-in/anonymous', '/update-user', '/get-session']) {
      assert.equal((await post(path, {})).status, 404, path);
    }
    for (const value of ['', 'x'.repeat(11), 'x'.repeat(129)]) assert.equal((await post('/sign-up/email', { email: email(), name: 'Native', password: value })).status, 400);
    assert.equal((await post('/sign-in/email', { email: email(), password }, undefined, { origin: 'https://elsewhere.test' })).status, 403);
    assert.equal((await post('/sign-in/email', { email: email(), password }, undefined, { authorization: 'Bearer test' })).status, 403);
    assert.equal((await post('/sign-in/email', { email: email(), password }, undefined, { authorization: '' })).status, 403);
    assert.equal((await post('/sign-in/social', { provider: 'github', idToken: { token: 'unsafe' } })).status, 400);
  });

  it('whole-set reset revokes session, CLI, device, MCP and proofs while preserving business identity', async () => {
    const user = await signup();
    await pool.query(`INSERT INTO ${schema}.business_history VALUES($1, 'preserved-plan', 19)`, [user.identity.id]);
    await pool.query(`UPDATE ${schema}.flight_mcp_users SET token_hash = 'old-token' WHERE site_user_id = $1`, [user.identity.id]);
    const start = await post('/password/github', { email: user.address });
    assert.equal(start.status, 200);
    await start.body.cancel();
    const grant = await realFetch(`${origin}/api/auth/device/code`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: 'flight-cli' }) });
    const device = await grant.json();
    assert.equal((await get(`/device?user_code=${device.user_code}`, user.cookies)).status, 200);
    assert.equal((await post('/device/approve', { userCode: device.user_code }, user.cookies)).status, 200);
    const secondGrant = await realFetch(`${origin}/api/auth/device/code`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: 'flight-cli' }) });
    const redeemedDevice = await secondGrant.json();
    assert.equal((await get(`/device?user_code=${redeemedDevice.user_code}`, user.cookies)).status, 200);
    assert.equal((await post('/device/approve', { userCode: redeemedDevice.user_code }, user.cookies)).status, 200);
    const exchanged = await realFetch(`${origin}/api/auth/device/token`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'flight-cli', device_code: redeemedDevice.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) });
    assert.equal(exchanged.status, 200, await exchanged.clone().text());
    const cli = await exchanged.json();
    assert.equal((await runtime.session({ authorization: `Bearer ${cli.access_token}` })).id, user.identity.id);
    assert.equal(await runtime.session({ authorization: `Bearer ${cli.access_token}`, cookie: '' }), null);
    const reset = await post('/password/reset', { email: user.address, code: user.codes[0], newPassword: replacement });
    assert.equal(reset.status, 200, await reset.clone().text());
    assert.equal(cookie(reset), '');
    assert.equal((await reset.json()).recoveryCodes.length, 5);
    assert.equal(await runtime.session({ cookie: user.cookies }), null);
    assert.equal(await other.session({ authorization: `Bearer ${cli.access_token}` }), null);
    assert.equal((await post('/sign-in/email', { email: user.address, password })).status, 400);
    const current = await post('/sign-in/email', { email: user.address, password: replacement });
    assert.equal((await runtime.session({ cookie: cookie(current) })).id, user.identity.id);
    assert.equal((await post('/password/reset', { email: user.address, code: user.codes[1], newPassword: replacement })).status, 400);
    assert.equal((await pool.query(`SELECT 1 FROM ${schema}."deviceCode" WHERE "userId"=$1`, [user.identity.id])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM ${schema}.flight_password_challenges WHERE user_id=$1`, [user.identity.id])).rowCount, 0);
    assert.equal((await pool.query(`SELECT token_hash FROM ${schema}.flight_mcp_users WHERE site_user_id=$1`, [user.identity.id])).rows[0].token_hash, null);
    assert.deepEqual((await pool.query(`SELECT plan, usage FROM ${schema}.business_history WHERE user_id=$1`, [user.identity.id])).rows[0], { plan: 'preserved-plan', usage: 19 });
  });

  it('two instances serialize code reuse and preserve durable failed attempts', async () => {
    const user = await signup();
    const attempts = await Promise.all([0, 1].map(() => post('/password/reset', { email: user.address, code: user.codes[0], newPassword: replacement })));
    assert.deepEqual(attempts.map(result => result.status).sort(), [200, 400]);
    const counters = await pool.query(`SELECT attempts FROM ${schema}.flight_password_limits WHERE attempts >= 2`);
    assert.ok(counters.rowCount >= 1);
    assert.equal((await post('/password/recovery-codes', { password: replacement }, user.cookies)).status, 400);
  });

  it('an old cookie queued behind reset cannot rotate codes or mint MCP credentials', async () => {
    const user = await signup();
    const barrier = delayBarrier();
    const held = lane.locked(async client => {
      barrier.entered();
      await barrier.wait;
      // The real reset endpoint is tested above; this barrier models its committed session revocation.
      await client.query('DELETE FROM session WHERE "userId" = $1', [user.identity.id]);
    });
    await barrier.reached;
    const rotate = post('/password/recovery-codes', { password }, user.cookies);
    const issue = assert.rejects(other.withCredential({ cookie: user.cookies }, async () => 'unsafe-issued'));
    barrier.release();
    await held;
    assert.equal((await rotate).status, 400);
    await issue;
  });

  async function normalOAuth(provider = 'github', browser) {
    const start = await post('/sign-in/social', { provider, callbackURL: `${origin}/#/account` }, browser);
    assert.equal(start.status, 200, await start.clone().text());
    const state = new URL((await start.json()).url).searchParams.get('state');
    const result = await get(`/callback/${provider}?state=${encodeURIComponent(state)}&code=local`, cookie(start));
    assert.equal(result.status, 302);
    return result;
  }
  function githubFixture(address, id) {
    global.fetch = async input => String(input).endsWith('/access_token') ? Response.json({ access_token: 'fixture-token', token_type: 'bearer', scope: 'read:user,user:email' })
      : String(input).endsWith('/user/emails') ? Response.json([{ email: address, verified: true, primary: true }])
        : String(input).endsWith('/user') ? Response.json({ id, email: null, name: 'Legacy GitHub', login: 'legacy-fixture' })
          : Promise.reject(new Error('Unexpected network'));
  }
  async function waitForLock(classId, objectId) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const result = await pool.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND objid = $2 AND NOT granted`, [classId, objectId]);
      if (result.rowCount) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('Expected actual PostgreSQL race barrier was not reached');
  }

  it('retains legacy-only GitHub identity and rejects automatic email linking/colliding recovery ownership', async () => {
    const address = email();
    githubFixture(address, 454545);
    const first = await normalOAuth();
    assert.equal(first.headers.get('location'), `${origin}/#/account`);
    const identity = await runtime.session({ cookie: cookie(first) });
    assert.equal(identity.emailVerified, true);
    const second = await normalOAuth();
    assert.equal((await other.session({ cookie: cookie(second) })).id, identity.id);
    const target = await signup();
    githubFixture(target.address, 555555);
    const collision = await normalOAuth();
    assert.match(collision.headers.get('location'), /error/);
    assert.equal(await runtime.session({ cookie: cookie(collision) }), null);
    assert.equal((await pool.query(`SELECT 1 FROM ${schema}.account WHERE "userId"=$1 AND "providerId"='github'`, [target.identity.id])).rowCount, 0);
    const start = await post('/password/github', { email: target.address });
    const state = new URL((await start.json()).url).searchParams.get('state');
    githubFixture(target.address, 454545); // Already belongs to the independently verified legacy account.
    const recovery = await get(`/callback/github?state=${state}&code=local`, cookie(start));
    assert.match(recovery.headers.get('location'), /recovery=error/);
    assert.equal((await runtime.session({ cookie: cookie(second) })).id, identity.id);
  });

  it('retains Google SDK signature/issuer/audience verification with bounded token and JWKS fetch', async () => {
    const { generateKeyPair, exportJWK, SignJWT } = require('jose');
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = await exportJWK(publicKey);
    const address = email();
    const token = await new SignJWT({ email: address, email_verified: true, name: 'Google fixture' })
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' }).setSubject('google-fixture-user')
      .setIssuer('https://accounts.google.com').setAudience('local-google-fixture').setIssuedAt().setExpirationTime('5m').sign(privateKey);
    global.fetch = async input => String(input) === 'https://oauth2.googleapis.com/token'
      ? Response.json({ access_token: 'google-fixture-access', id_token: token, token_type: 'bearer' })
      : String(input) === 'https://www.googleapis.com/oauth2/v3/certs' ? Response.json({ keys: [{ ...jwk, kid: 'fixture-key', alg: 'RS256', use: 'sig' }] })
        : Promise.reject(new Error('Unexpected network'));
    const result = await normalOAuth('google');
    assert.equal(result.headers.get('location'), `${origin}/#/account`);
    const identity = await runtime.session({ cookie: cookie(result) });
    assert.equal(identity.email, address);
    assert.equal(identity.emailVerified, true);
  });

  it('fences real old-password verification-to-session insertion against a concurrent reset', async () => {
    const user = await signup();
    const blocker = await pool.connect();
    try {
      await blocker.query('SELECT pg_advisory_lock(1050999, 777)');
      await pool.query(`CREATE FUNCTION ${schema}.session_race_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(1050999, 777); RETURN NEW; END $$;
        CREATE TRIGGER session_race_barrier BEFORE INSERT ON ${schema}.session
          FOR EACH ROW EXECUTE FUNCTION ${schema}.session_race_barrier();`);
      const login = post('/sign-in/email', { email: user.address, password });
      await waitForLock(1050999, 777); // SDK has verified the old password and is inserting its session.
      const reset = post('/password/reset', { email: user.address, code: user.codes[0], newPassword: replacement });
      await waitForLock(1050901, 9); // Reset must wait on the OTHER replica's global credential lane.
      await blocker.query('SELECT pg_advisory_unlock(1050999, 777)');
      const issued = await login;
      assert.equal(issued.status, 200);
      assert.equal((await reset).status, 200);
      assert.equal(await other.session({ cookie: cookie(issued) }), null);
      assert.equal((await post('/sign-in/email', { email: user.address, password })).status, 400);
    } finally {
      blocker.release(true);
      await pool.query(`DROP TRIGGER IF EXISTS session_race_barrier ON ${schema}.session;
        DROP FUNCTION IF EXISTS ${schema}.session_race_barrier()`);
    }
  });

  it('GitHub callback creates only opaque proof; explicit completion binds verified ownership and resets', async () => {
    const user = await signup();
    const start = await post('/password/github', { email: user.address });
    const browser = cookie(start);
    const url = new URL((await start.json()).url);
    assert.equal(url.searchParams.get('redirect_uri'), `${origin}/api/auth/callback/github`);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const state = url.searchParams.get('state');
    global.fetch = async (input, options) => {
      const address = String(input);
      if (address === 'https://github.com/login/oauth/access_token') {
        const body = new URLSearchParams(options.body);
        assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), url.searchParams.get('code_challenge'));
        return Response.json({ access_token: 'network-fixture' });
      }
      if (address === 'https://api.github.com/user') return Response.json({ id: 123456 });
      if (address === 'https://api.github.com/user/emails') return Response.json([{ email: user.address, verified: true }]);
      throw new Error('Unexpected network');
    };
    const callback = await get(`/callback/github?state=${state}&code=local-code`, browser);
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), `${origin}/#/account`);
    const proofCookie = cookie(callback);
    assert.doesNotMatch(proofCookie, /session_token/);
    assert.equal(await runtime.session({ cookie: proofCookie }), null);
    assert.deepEqual(await (await get('/password/proof', proofCookie)).json(), { ready: true, email: user.address });
    const complete = await post('/password/github/complete', { newPassword: replacement }, proofCookie);
    assert.equal(complete.status, 200, await complete.clone().text());
    assert.equal((await complete.json()).recoveryCodes.length, 5);
    assert.equal(await runtime.session({ cookie: user.cookies }), null);
    assert.deepEqual(await (await get('/password/proof', proofCookie)).json(), { ready: false });
    assert.equal((await post('/password/github/complete', { newPassword: replacement }, proofCookie)).status, 400);
    const login = await post('/sign-in/email', { email: user.address, password: replacement });
    assert.equal((await runtime.session({ cookie: cookie(login) })).emailVerified, true);
  });

  it('rejects mismatched GitHub verified email and stale pre-reset state without minting sessions', async () => {
    const user = await signup();
    const start = await post('/password/github', { email: user.address });
    const browser = cookie(start);
    const state = new URL((await start.json()).url).searchParams.get('state');
    global.fetch = async input => String(input).endsWith('/access_token') ? Response.json({ access_token: 'fixture' })
      : String(input).endsWith('/user/emails') ? Response.json([{ email: user.address, verified: false }]) : Response.json({ id: 98765 });
    const callback = await get(`/callback/github?state=${state}&code=local`, browser);
    assert.match(callback.headers.get('location'), /recovery=error/);
    assert.deepEqual(await (await get('/password/proof', cookie(callback))).json(), { ready: false });
    const newStart = await post('/password/github', { email: user.address });
    const newState = new URL((await newStart.json()).url).searchParams.get('state');
    assert.equal((await post('/password/reset', { email: user.address, code: user.codes[0], newPassword: replacement })).status, 200);
    const stale = await get(`/callback/github?state=${newState}&code=local`, cookie(newStart));
    assert.match(stale.headers.get('location'), /recovery=error/);
  });
});
