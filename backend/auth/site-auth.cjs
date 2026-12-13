// Runtime bridge for Better Auth's ESM package in the CommonJS Nest app (Node 22).
const { createHmac, randomBytes } = require('node:crypto');
const { Pool } = require('pg');
const { betterAuth } = require('better-auth');
const { APIError, createAuthMiddleware } = require('better-auth/api');
const { getMigrations } = require('better-auth/db/migration');
const { fromNodeHeaders } = require('better-auth/node');
const { emailOTP } = require('better-auth/plugins/email-otp');
const { deviceAuthorization } = require('better-auth/plugins/device-authorization');
const { bearer } = require('better-auth/plugins/bearer');
const { AsyncLocalStorage } = require('node:async_hooks');
const { passwordRuntime, boundedGithub, boundedGoogle } = require('./site-password.cjs');

function buildSiteAuth(config, access) {
  const { origin, secret, databaseUrl, github, google, mail } = config;
  const pool = new Pool({ connectionString: databaseUrl, max: 3, connectionTimeoutMillis: 5000,
    statement_timeout: 5000, query_timeout: 6000, idleTimeoutMillis: 10000 });
  pool.on('error', () => undefined);
  const invited = (email) => access.isEmailInvited(email);
  const hashOtp = async (otp) => createHmac('sha256', secret).update(`email-otp:${otp}`).digest('hex');
  const fence = new AsyncLocalStorage();
  const auth = betterAuth({
    baseURL: origin, basePath: '/api/auth', secret, database: pool, trustedOrigins: [origin],
    appName: '随心飞', telemetry: { enabled: false }, logger: { disabled: true },
    session: { expiresIn: 7 * 86400, updateAge: 86400, cookieCache: { enabled: false },
      additionalFields: { cliSession: { type: 'boolean', defaultValue: false, input: false } } },
    emailAndPassword: { enabled: true, minPasswordLength: 12, maxPasswordLength: 128, requireEmailVerification: false },
    databaseHooks: { session: { create: { before: async (session, ctx) => {
      fence.getStore()?.();
      if (ctx?.path !== '/device/token') return;
      const user = await ctx.context.internalAdapter.findUserById(session.userId);
      if (!user || !(await access.siteUser(user))?.active) throw new APIError('FORBIDDEN', { message: 'Account unavailable' });
      return { data: { ...session, cliSession: true, expiresAt: new Date(Date.now() + 3600000) } };
    } } } },
    rateLimit: { enabled: true, window: 60, max: 60, storage: 'database', customRules: { '/sign-in/social': { window: 60, max: 12 } } },
    advanced: { cookiePrefix: 'flight-site', useSecureCookies: origin.startsWith('https:') },
    onAPIError: { errorURL: `${origin}/?login=error#/account` },
    socialProviders: { ...(github && { github }), ...(google && { google }) },
    account: { encryptOAuthTokens: true, accountLinking: { enabled: false } },
    user: { validateUserInfo: async ({ user, source }) => {
      if (source.method === 'email-password') return;
      if (!user.email || user.emailVerified !== true) return { error: { code: 'VERIFIED_EMAIL_REQUIRED', message: 'Verified email required' } };
      if (source.method === 'email-otp' && !await invited(user.email)) {
        return { error: { code: 'INVITATION_REQUIRED', message: 'Email invitation required' } };
      }
    } },
    hooks: {
      before: createAuthMiddleware(async ctx => {
        if (ctx.path === '/device/code' && (ctx.body?.user_id !== undefined || ctx.body?.scope !== undefined)) {
          throw new APIError('BAD_REQUEST', { message: 'Only browser-approved account authorization is supported' });
        }
        if (!['/email-otp/send-verification-otp', '/sign-in/email-otp'].includes(ctx.path)) return;
        const sending = ctx.path === '/email-otp/send-verification-otp';
        const email = ctx.body?.email;
        if (!mail || (sending && ctx.body?.type !== 'sign-in')) throw new APIError('BAD_REQUEST', { message: 'Email sign-in unavailable' });
        if (typeof email !== 'string' || !await invited(email)) {
          if (sending) return ctx.json({ success: true });
          throw new APIError('UNAUTHORIZED', { message: 'Invalid sign-in code' });
        }
        // Admit before generating the next code so rejected resends cannot invalidate the current one.
        if (sending && !await access.reserveEmail(email, config.emailDayLimit)) {
          throw new APIError('TOO_MANY_REQUESTS', { message: 'Try again later' });
        }
      }),
      after: createAuthMiddleware(async ctx => {
        // Use only the HttpOnly cookie; do not expose the session token to JS.
        if (ctx.path === '/sign-in/email-otp' && ctx.context.newSession) return ctx.json({ ok: true });
      }),
    },
    plugins: [{ id: 'bounded-provider-io', init(ctx) {
      return { context: { socialProviders: ctx.socialProviders.map(provider =>
        provider.id === 'github' ? boundedGithub(provider, github) :
          provider.id === 'google' ? boundedGoogle(provider, google) : provider) } };
    } }, deviceAuthorization({ expiresIn: '10m', interval: '5s', verificationUri: `${origin}/#/cli-authorize`,
      validateClient: clientId => clientId === 'flight-cli' }),
    // The stock after hook exposes website HttpOnly tokens through set-auth-token.
    { id: 'cli-bearer', hooks: { before: bearer().hooks.before } },
    ...(mail ? [emailOTP({ expiresIn: 300, allowedAttempts: 3, storeOTP: { hash: hashOtp },
      async sendVerificationOTP({ email, otp }) { await mail(email, otp); },
    })] : [])],
  });
  let migration;
  async function ready() {
    // Session-level lock across instances; migration itself uses the other pool connection.
    migration ??= (async () => {
      const client = await pool.connect();
      try {
        await client.query('SELECT pg_advisory_lock(1050901, 3)');
        const { runMigrations } = await getMigrations(auth.options);
        await runMigrations();
      } finally { client.release(true); }
    })().catch(error => { migration = undefined; throw error; });
    return migration;
  }
  const routes = new Set(['/email-otp/send-verification-otp', '/sign-in/email-otp', '/sign-in/social', '/sign-out']);
  const passwordRoutes = new Set(['/sign-up/email', '/sign-in/email', '/password/recovery-codes', '/password/reset', '/password/github', '/password/github/complete']);
  const passwords = passwordRuntime(config, auth, access, session);
  async function session(headers) {
    const cli = headers.authorization !== undefined;
    if (cli ? (headers.cookie !== undefined || headers.origin !== undefined || !/^Bearer [A-Za-z0-9_-]{16,256}$/.test(headers.authorization))
      : !headers.cookie?.includes('flight-site.session_token=')) return null;
    await ready();
    const result = await auth.api.getSession({ headers: fromNodeHeaders(headers), query: { disableRefresh: true } });
    return result?.user && Boolean(result.session.cliSession) === cli
      ? { id: result.user.id, name: result.user.name, email: result.user.email, emailVerified: result.user.emailVerified === true } : null;
  }
  return {
    async handle(req, res) {
      const path = req.path.slice('/api/auth'.length);
      const provider = path === '/callback/github' ? github : path === '/callback/google' ? google : undefined;
      const callback = req.method === 'GET' && provider;
      const devicePublic = req.method === 'POST' && ['/device/code', '/device/token'].includes(path);
      const deviceBrowser = (req.method === 'GET' && path === '/device') || (req.method === 'POST' && ['/device/approve', '/device/deny'].includes(path));
      const proof = req.method === 'GET' && path === '/password/proof';
      const password = req.method === 'POST' && passwordRoutes.has(path);
      if (req.headers.authorization !== undefined || (devicePublic && (req.headers.cookie !== undefined || req.headers.origin !== undefined))) {
        return res.status(403).json({ message: 'Invalid authorization channel' });
      }
      if (!callback && !devicePublic && ((req.method === 'POST' && req.headers.origin !== origin)
        || (req.headers.origin && req.headers.origin !== origin))) return res.status(routes.has(path) ? 404 : 403).json({ message: 'Invalid origin' });
      if (!devicePublic && !deviceBrowser && !callback && !proof && !password && !(req.method === 'POST' && routes.has(path))) {
        return res.status(404).json({ message: 'Unavailable' });
      }
      if (req.originalUrl.length > 8192) return res.status(400).json({ message: 'Invalid request' });
      let body = {};
      if (req.method === 'POST') {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return res.status(400).json({ message: 'Invalid request' });
        const chunks = [];
        let size = 0;
        // Raw stream has not yet passed Nest's parser. Timeout slow uploads, cap bytes.
        const timer = setTimeout(() => req.destroy(), 5000);
        try {
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 4096) return res.status(413).json({ message: 'Invalid request' });
            chunks.push(chunk);
          }
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 8) throw new Error('Invalid body');
        } catch { return res.status(400).json({ message: 'Invalid request' }); }
        finally { clearTimeout(timer); }
      }
      const allowedFields = {
        '/sign-up/email': ['email', 'password', 'name'], '/sign-in/email': ['email', 'password'],
        '/password/recovery-codes': ['password'], '/password/reset': ['email', 'code', 'newPassword'],
        '/password/github': ['email'], '/password/github/complete': ['newPassword'],
        '/sign-in/social': ['provider', 'callbackURL', 'errorCallbackURL', 'newUserCallbackURL', 'disableRedirect'],
        '/email-otp/send-verification-otp': ['email', 'type'], '/sign-in/email-otp': ['email', 'otp'],
        '/device/code': ['client_id'], '/device/token': ['client_id', 'device_code', 'grant_type'],
        '/device/approve': ['userCode'], '/device/deny': ['userCode'], '/sign-out': [],
      }[path];
      if (req.method === 'POST' && (!allowedFields || Object.keys(body).some(key => !allowedFields.includes(key))
        || Object.values(body).some(value => typeof value === 'string' && value.length > 512))) {
        return res.status(400).json({ message: 'Invalid request' });
      }
      await ready();
      await passwords.ready();
      try {
        return await passwords.locked((client, check) => fence.run(check, async () => {
          if (password || proof || (callback && path === '/callback/github' && await passwords.handlesCallback(req))) {
            return passwords.handle(client, req, res, path, body, check);
          }
          if (deviceBrowser) {
            // Revalidate after waiting for reset; SDK rechecks ownership inside this lane.
            const user = await session(req.headers);
            if (!user || !(await access.siteUser(user))?.active) return res.status(403).json({ message: 'Account unavailable' });
          }
          check();
          const request = new Request(new URL(req.originalUrl, origin), { method: req.method,
            headers: fromNodeHeaders(req.headers), ...(req.method === 'POST' && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20000) });
          const result = await auth.handler(request);
          check();
          for (const [key, value] of result.headers) {
            if (!['set-cookie', 'set-auth-token'].includes(key)) res.setHeader(key, value);
          }
          const cookies = result.headers.getSetCookie();
          if (cookies.length) res.setHeader('Set-Cookie', cookies);
          return res.status(result.status).send(await result.text());
        }));
      } catch (error) {
        return res.status(error.status === 429 ? 429 : error.status === 400 ? 400 : 503).json({ message: 'Recovery unavailable' });
      }
    },
    session,
    async withCredential(headers, operation) {
      await ready();
      await passwords.ready();
      return passwords.locked(async (_client, check) => {
        const identity = await session(headers);
        if (!identity) throw new APIError('UNAUTHORIZED', { message: 'Sign in again' });
        check();
        return operation(identity);
      });
    },
    async revokeCli(headers) {
      if (!headers.authorization || !await session(headers)) return false;
      await auth.api.signOut({ headers: fromNodeHeaders(headers) });
      return true;
    },
    close: async () => { await passwords.close(); await pool.end(); },
  };
}

function resendMailer(apiKey, from) {
  return async (email, otp) => {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(7000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomBytes(16).toString('hex') },
      body: JSON.stringify({ from, to: [email], subject: '随心飞登录验证码', text: `登录验证码：${otp}。5 分钟内有效。如非本人操作，请忽略。` }),
    });
    await res.body?.cancel();
    if (!res.ok) throw new APIError('SERVICE_UNAVAILABLE', { message: 'Email delivery unavailable' });
  };
}

module.exports = { buildSiteAuth, resendMailer };
