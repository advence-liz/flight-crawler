const { createHmac, randomBytes, randomUUID, createHash } = require('node:crypto');
const { Pool } = require('pg');

const digest = (secret, domain, value) => createHmac('sha256', secret).update(`${domain}:${value}`).digest('hex');
function recoverySet(secret) {
  const codes = Array.from({ length: 5 }, () => randomBytes(16).toString('hex'));
  return { codes, hashes: codes.map(code => digest(secret, 'recovery', code)) };
}
const emailValue = value => typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value.toLowerCase() : null;
const passwordValue = value => typeof value === 'string' && value.length >= 12 && value.length <= 128;
const failure = () => Object.assign(new Error('Recovery unavailable'), { status: 400 });
const busy = () => Object.assign(new Error('Try again later'), { status: 429 });

async function boundedJson(url, options = {}) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(6000) });
  if (!response.ok) { await response.body?.cancel(); throw failure(); }
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) { await reader.cancel(); throw failure(); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Public plugin init may customize context/provider methods. Preserve the SDK's
// state, linking, token encryption and session code; bound only GitHub HTTPS I/O.
function boundedGithub(provider, github) {
  const { createRequire } = require('node:module');
  const sdkRequire = createRequire(require.resolve('better-auth'));
  const { getOAuth2Tokens } = sdkRequire('@better-auth/core/oauth2');
  return { ...provider,
    async validateAuthorizationCode({ code, codeVerifier, redirectURI }) {
      const data = await boundedJson('https://github.com/login/oauth/access_token', { method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: github.clientId, client_secret: github.clientSecret,
          grant_type: 'authorization_code', code, code_verifier: codeVerifier || '', redirect_uri: redirectURI }).toString() });
      if (typeof data.access_token !== 'string' || data.access_token.length > 2048) throw failure();
      return getOAuth2Tokens(data);
    },
    async getUserInfo(token) {
      const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token.accessToken}`, 'User-Agent': 'flight-auth' };
      const profile = await boundedJson('https://api.github.com/user', { headers });
      const emails = await boundedJson('https://api.github.com/user/emails', { headers });
      if (!Number.isSafeInteger(profile.id) || profile.id <= 0 || !Array.isArray(emails)) throw failure();
      const email = profile.email || (emails.find(item => item.primary) || emails[0])?.email;
      return { user: { name: profile.name || profile.login || '', email,
        image: profile.avatar_url, emailVerified: emails.some(item => item.email === email && item.verified === true) }, data: profile };
    },
  };
}

function boundedGoogle(provider, google) {
  const { createRequire } = require('node:module');
  const sdkRequire = createRequire(require.resolve('better-auth'));
  const { getOAuth2Tokens } = sdkRequire('@better-auth/core/oauth2');
  const { importJWK } = require('jose');
  return { ...provider,
    async validateAuthorizationCode({ code, codeVerifier, redirectURI }) {
      const data = await boundedJson('https://oauth2.googleapis.com/token', { method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: google.clientId, client_secret: google.clientSecret,
          grant_type: 'authorization_code', code, code_verifier: codeVerifier || '', redirect_uri: redirectURI }).toString() });
      if (typeof data.access_token !== 'string' || data.access_token.length > 2048) throw failure();
      return getOAuth2Tokens(data);
    },
    // Retain SDK issuer/audience/algorithm/nonce/claim verification; only replace I/O.
    idToken: { ...provider.idToken, jwks: async header => {
      const data = await boundedJson('https://www.googleapis.com/oauth2/v3/certs');
      if (!Array.isArray(data.keys)) throw failure();
      const key = data.keys.find(item => item.kid === header.kid);
      if (!key) throw failure();
      return importJWK(key, 'RS256');
    } },
  };
}

// A dedicated, bounded global lane serializes ALL credential issuance and reset across
// replicas. SDK queries use their own pool, never the connection holding/waiting on this
// lock. Deliberate low-volume tradeoff: unrelated auth mutations also serialize. No
// monkey-patching private SDK adapters. Never release a lock while its operation runs.
function passwordRuntime(config, auth, access, session) {
  const { fromNodeHeaders } = require('better-auth/node');
  const { secret, origin, databaseUrl, github } = config;
  const lane = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000,
    statement_timeout: 5000, query_timeout: 6000, idleTimeoutMillis: 10000 });
  lane.on('error', () => undefined);
  let pending = 0;
  let initialized;
  const cookieName = `${origin.startsWith('https:') ? '__Secure-' : ''}flight-site.recovery`;
  const generation = hash => digest(secret, 'generation', hash || 'no-credential');
  async function ready() {
    initialized ??= locked(client => client.query(`
      CREATE TABLE IF NOT EXISTS flight_password_codes (
        user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
        code_hash text NOT NULL, PRIMARY KEY(user_id, code_hash));
      CREATE TABLE IF NOT EXISTS flight_password_challenges (
        key_hash text PRIMARY KEY, user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
        generation text NOT NULL, kind text NOT NULL, github_id text, expires_at timestamptz NOT NULL);
      CREATE TABLE IF NOT EXISTS flight_password_limits (
        key_hash text NOT NULL, window_id bigint NOT NULL, attempts integer NOT NULL,
        PRIMARY KEY(key_hash, window_id));
    `)).catch(error => { initialized = undefined; throw error; });
    await initialized;
  }
  async function locked(operation) {
    if (pending >= 8) throw busy();
    pending++;
    let client;
    try {
      client = await lane.connect();
      await client.query("SET lock_timeout = '5s'");
      await client.query('SELECT pg_advisory_lock(1050901, 9)');
      const deadline = Date.now() + 20000;
      const check = () => { if (Date.now() >= deadline) throw busy(); };
      const query = client.query.bind(client);
      // Only OUR lane connection, never a private SDK adapter: bound each query by
      // the remaining wall clock. On timeout, release(true) cancels this connection's
      // work and rolls back before PostgreSQL releases its advisory lock.
      client.query = (text, values) => {
        check();
        return query({ text, values, query_timeout: Math.max(1, Math.min(6000, deadline - Date.now())) });
      };
      // An expired SDK operation cannot mint a session (checked in session-create hook).
      return await operation(client, check);
    } finally {
      // Destroying this connection also releases a session advisory lock on any error.
      client?.release(true);
      pending--;
    }
  }
  async function throttle(client, req, target, category = 'recovery') {
    // Deliberately autocommit BEFORE any reset transaction: failures never roll these back.
    const window = Math.floor(Date.now() / 900000);
    const keys = [digest(secret, 'limit', `${category}:ip:${req.socket.remoteAddress || 'unknown'}`),
      digest(secret, 'limit', `${category}:target:${target}`)];
    // A TCP peer may be a shared proxy: retain a coarse aggregate ceiling,
    // while the strict budget belongs to the actual account, not the socket.
    const result = await client.query(`INSERT INTO flight_password_limits(key_hash, window_id, attempts)
      SELECT unnest($1::text[]), $2, 1 ON CONFLICT(key_hash, window_id)
      DO UPDATE SET attempts = flight_password_limits.attempts + 1 RETURNING key_hash, attempts`, [keys, window]);
    if (result.rows.some(row => row.attempts > (row.key_hash === keys[0] ? 300 : 12))) throw busy();
    await client.query('DELETE FROM flight_password_limits WHERE window_id < $1', [window - 2]);
    await client.query('DELETE FROM flight_password_challenges WHERE expires_at < now()');
  }
  async function credential(client, email) {
    const result = await client.query(`SELECT u.id, u.email, u."emailVerified", a.password
      FROM "user" u LEFT JOIN account a ON a."userId" = u.id AND a."providerId" = 'credential' WHERE u.email = $1`, [email]);
    return result.rows[0];
  }
  async function rotate(client, userId) {
    const set = recoverySet(secret);
    await client.query('DELETE FROM flight_password_codes WHERE user_id = $1', [userId]);
    await client.query('INSERT INTO flight_password_codes(user_id, code_hash) SELECT $1, unnest($2::text[])', [userId, set.hashes]);
    return set.codes;
  }
  async function transaction(client, operation) {
    await client.query('BEGIN');
    try { const result = await operation(); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; }
  }
  async function reset(client, user, hash, githubId) {
    return transaction(client, async () => {
      await client.query('SELECT id FROM "user" WHERE id = $1 FOR UPDATE', [user.id]);
      if (githubId) {
        const owner = await client.query(`SELECT "userId" FROM account WHERE "providerId" = 'github' AND "accountId" = $1`, [githubId]);
        if (owner.rows.some(row => row.userId !== user.id)) throw failure();
        await client.query(`DELETE FROM account WHERE "providerId" = 'github' AND "userId" = $1`, [user.id]);
        await client.query(`INSERT INTO account(id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
          VALUES ($1, $2, 'github', $3, now(), now())`, [randomUUID(), githubId, user.id]);
        // Positive matching verified GitHub email is now explicitly bound, never callback auto-link.
        await client.query('UPDATE "user" SET "emailVerified" = true, "updatedAt" = now() WHERE id = $1', [user.id]);
      }
      const updated = await client.query(`UPDATE account SET password = $2, "updatedAt" = now()
        WHERE "userId" = $1 AND "providerId" = 'credential'`, [user.id, hash]);
      if (!updated.rowCount) await client.query(`INSERT INTO account(id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
        VALUES ($1, $2, 'credential', $2, $3, now(), now())`, [randomUUID(), user.id, hash]);
      await client.query('DELETE FROM session WHERE "userId" = $1', [user.id]);
      await client.query('DELETE FROM "deviceCode" WHERE "userId" = $1', [user.id]);
      await client.query('UPDATE flight_mcp_users SET token_hash = NULL WHERE site_user_id = $1', [user.id]);
      await client.query('DELETE FROM flight_password_challenges WHERE user_id = $1', [user.id]);
      return rotate(client, user.id);
    });
  }
  function cookie(res, value, age = 600) {
    res.setHeader('Set-Cookie', `${cookieName}=${value}; Path=/api/auth; HttpOnly; SameSite=Lax; Max-Age=${age}${origin.startsWith('https:') ? '; Secure' : ''}`);
  }
  function readCookie(req) {
    const matches = (req.headers.cookie || '').split(';').map(value => value.trim()).filter(value => value.startsWith(`${cookieName}=`));
    if (matches.length !== 1) return null;
    const value = matches[0].slice(cookieName.length + 1);
    return /^[0-9a-f]{64}$/.test(value) ? value : null;
  }
  const jsonFetch = boundedJson;
  async function proof(client, req) {
    const raw = readCookie(req);
    if (!raw) return null;
    const row = (await client.query(`SELECT c.*, u.email, a.password FROM flight_password_challenges c
      JOIN "user" u ON u.id = c.user_id LEFT JOIN account a ON a."userId" = u.id AND a."providerId" = 'credential'
      WHERE key_hash = $1 AND kind = 'proof' AND expires_at > now()`, [digest(secret, 'challenge', raw)])).rows[0];
    return row && row.generation === generation(row.password) ? row : null;
  }
  async function callback(client, req, res, check) {
    const url = new URL(req.originalUrl, origin);
    const state = url.searchParams.get('state');
    const browser = readCookie(req);
    if (!github || !browser || state !== browser || !/^[0-9a-f]{64}$/.test(state)) throw failure();
    const challenge = (await client.query(`SELECT * FROM flight_password_challenges WHERE key_hash = $1
      AND kind = 'github' AND expires_at > now()`, [digest(secret, 'challenge', state)])).rows[0];
    if (!challenge) throw failure();
    // Consume on any callback, including denied/failed upstream authorization.
    await client.query('DELETE FROM flight_password_challenges WHERE key_hash = $1', [challenge.key_hash]);
    const user = (await client.query('SELECT email FROM "user" WHERE id = $1', [challenge.user_id])).rows[0];
    const target = user && await credential(client, user.email);
    const code = url.searchParams.get('code');
    if (!target || generation(target.password) !== challenge.generation || !code || code.length > 512) throw failure();
    const verifier = digest(secret, 'pkce', state);
    const token = await jsonFetch('https://github.com/login/oauth/access_token', { method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: github.clientId, client_secret: github.clientSecret,
        code, code_verifier: verifier, redirect_uri: `${origin}/api/auth/callback/github` }).toString() });
    if (typeof token.access_token !== 'string' || token.access_token.length > 2048) throw failure();
    const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token.access_token}`, 'User-Agent': 'flight-auth' };
    const profile = await jsonFetch('https://api.github.com/user', { headers });
    const emails = await jsonFetch('https://api.github.com/user/emails', { headers });
    if (!Number.isSafeInteger(profile.id) || profile.id <= 0 || !Array.isArray(emails)
      || !emails.some(item => item.verified === true && emailValue(item.email) === target.email)) throw failure();
    check();
    const owner = await client.query(`SELECT "userId" FROM account WHERE "providerId" = 'github' AND "accountId" = $1`, [String(profile.id)]);
    if (owner.rows.some(row => row.userId !== target.id)) throw failure();
    const raw = randomBytes(32).toString('hex');
    await client.query(`INSERT INTO flight_password_challenges(key_hash, user_id, generation, kind, github_id, expires_at)
      VALUES ($1, $2, $3, 'proof', $4, now() + interval '10 minutes')`,
    [digest(secret, 'challenge', raw), target.id, challenge.generation, String(profile.id)]);
    cookie(res, raw);
    return res.redirect(302, `${origin}/#/account`);
  }
  async function handlesCallback(req) {
    const state = new URL(req.originalUrl, origin).searchParams.get('state');
    // Tagged random state is public CSRF state, never a recovery proof.
    return state?.startsWith('r_');
  }
  async function handle(client, req, res, path, body, check) {
    const context = await auth.$context;
    if (path === '/callback/github') {
      // Strip public routing tag while preserving exact opaque browser/state match.
      req.originalUrl = req.originalUrl.replace(/([?&]state=)r_/, '$1');
      try { return await callback(client, req, res, check); }
      catch { cookie(res, '', 0); return res.redirect(302, `${origin}/?recovery=error#/account`); }
    }
    if (path === '/password/proof') {
      const row = await proof(client, req);
      return res.json(row ? { ready: true, email: row.email } : { ready: false });
    }
    const email = emailValue(body.email);
    // Resolve from the genuine session after the lane wait, never trust a body ID.
    const rotationIdentity = path === '/password/recovery-codes' ? await session(req.headers) : null;
    const target = email || (path === '/password/recovery-codes' ? rotationIdentity?.id || 'unauthenticated' : readCookie(req) || 'invalid');
    await throttle(client, req, target, path.startsWith('/sign-') ? 'password-login' : 'recovery');
    if (path === '/sign-up/email' || path === '/sign-in/email') {
      if (!email || !passwordValue(body.password) || (path === '/sign-up/email'
        && (typeof body.name !== 'string' || body.name.trim().length < 1 || body.name.length > 60))) throw failure();
      if (path === '/sign-up/email') {
        // No duplicate email signup may inherit any pre-existing account's identity.
        if (await credential(client, email)) throw failure();
      }
      check();
      const result = await (path === '/sign-up/email' ? auth.api.signUpEmail : auth.api.signInEmail)({
        body: { email, password: body.password, ...(path === '/sign-up/email' && { name: body.name.trim() }) },
        headers: fromNodeHeaders(req.headers), asResponse: true });
      if (!result.ok) { await result.body?.cancel(); throw failure(); }
      await result.body?.cancel();
      check();
      let codes;
      if (path === '/sign-up/email') {
        const user = await credential(client, email);
        codes = await transaction(client, () => rotate(client, user.id));
      }
      const cookies = result.headers.getSetCookie();
      if (cookies.length) res.setHeader('Set-Cookie', cookies);
      return res.json({ ok: true, ...(codes && { recoveryCodes: codes }) });
    }
    if (path === '/password/recovery-codes') {
      if (!passwordValue(body.password)) throw failure();
      // Resolve after acquiring the lane: revoked cookies cannot authorize a waiting operation.
      const identity = rotationIdentity;
      if (!identity || !(await access.siteUser(identity))?.active) throw failure();
      const user = await credential(client, identity.email);
      if (!user || user.id !== identity.id || !user.password || !await context.password.verify({ hash: user.password, password: body.password })) throw failure();
      check();
      const codes = await transaction(client, async () => {
        await client.query('DELETE FROM flight_password_challenges WHERE user_id = $1', [identity.id]);
        return rotate(client, identity.id);
      });
      return res.json({ recoveryCodes: codes });
    }
    if (path === '/password/reset') {
      if (!email || !passwordValue(body.newPassword) || typeof body.code !== 'string' || !/^[0-9a-f]{32}$/.test(body.code)) throw failure();
      const user = await credential(client, email);
      if (!user?.password) throw failure();
      const found = await client.query('SELECT 1 FROM flight_password_codes WHERE user_id = $1 AND code_hash = $2', [user.id, digest(secret, 'recovery', body.code)]);
      if (!found.rowCount) throw failure();
      const hash = await context.password.hash(body.newPassword);
      check();
      return res.json({ ok: true, recoveryCodes: await reset(client, user, hash) });
    }
    if (path === '/password/github') {
      if (!github || !email) throw failure();
      const user = await credential(client, email);
      // Existing genuine OAuth users can explicitly add a password too.
      if (!user) throw failure();
      const raw = randomBytes(32).toString('hex');
      await client.query(`INSERT INTO flight_password_challenges(key_hash, user_id, generation, kind, expires_at)
        VALUES ($1, $2, $3, 'github', now() + interval '10 minutes')`, [digest(secret, 'challenge', raw), user.id, generation(user.password)]);
      cookie(res, raw);
      const url = new URL('https://github.com/login/oauth/authorize');
      const verifier = digest(secret, 'pkce', raw);
      url.search = new URLSearchParams({ client_id: github.clientId, redirect_uri: `${origin}/api/auth/callback/github`,
        scope: 'read:user user:email', state: `r_${raw}`, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url') }).toString();
      return res.json({ url: url.toString() });
    }
    if (path === '/password/github/complete') {
      if (!passwordValue(body.newPassword)) throw failure();
      const row = await proof(client, req);
      if (!row) throw failure();
      const hash = await context.password.hash(body.newPassword);
      check();
      const codes = await reset(client, { id: row.user_id }, hash, row.github_id);
      cookie(res, '', 0);
      return res.json({ ok: true, recoveryCodes: codes });
    }
    throw failure();
  }
  return { ready, locked, handle, handlesCallback, close: () => lane.end() };
}
module.exports = { passwordRuntime, recoverySet, boundedGithub, boundedGoogle };
