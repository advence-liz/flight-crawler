const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

async function openBrowser(url) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
  await new Promise(resolve => {
    const child = spawn(command, [url], { stdio: 'ignore', shell: false, timeout: 10000 });
    child.once('error', resolve);
    child.once('exit', resolve);
  });
}
async function json(response) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.length;
    if (length > 65536) throw new Error('Invalid authorization response.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('Invalid authorization response.'); }
}
async function login(origin, io = {}) {
  const base = new URL(origin);
  if (origin !== base.origin || !(base.protocol === 'https:' || (base.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(base.hostname)))) throw new Error('Invalid authorization origin.');
  const signal = AbortSignal.any([AbortSignal.timeout(600000), ...(io.signal ? [io.signal] : [])]);
  signal.throwIfAborted();
  const fetch = io.fetch ?? globalThis.fetch;
  const post = async (path, body) => {
    signal.throwIfAborted();
    const response = await fetch(`${origin}/api/auth/device/${path}`, { method: 'POST', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { response, data: await json(response) };
  };
  const issued = await post('code', { client_id: 'flight-cli' });
  const device = issued.data;
  if (!issued.response.ok || !device || typeof device.verification_uri !== 'string' || !/^[A-Za-z0-9_-]{16,191}$/.test(device.device_code ?? '')
    || !/^[A-Z0-9-]{6,32}$/.test(device.user_code ?? '') || !Number.isInteger(device.expires_in) || device.expires_in < 1 || device.expires_in > 600
    || !Number.isInteger(device.interval) || device.interval < 1 || device.interval > 30) throw new Error('Invalid device authorization response.');
  const url = new URL(device.verification_uri);
  if (url.origin !== origin || url.pathname !== '/' || url.search || url.hash !== '#/cli-authorize') throw new Error('Untrusted authorization page.');
  url.hash = `/cli-authorize?user_code=${encodeURIComponent(device.user_code)}`;
  const output = JSON.stringify({ authorization: { url: url.href, userCode: device.user_code }, message: 'Open this page, sign in, and approve only if its code matches this terminal.' }) + '\n';
  if (typeof io.stderr === 'function') io.stderr(output); else (io.stderr ?? process.stderr).write(output);
  const deadline = Date.now() + device.expires_in * 1000;
  await (io.openBrowser ?? openBrowser)(url.href).catch(error => { if (io.openBrowser) throw error; });
  let interval = device.interval * 1000;
  for (;;) {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('Device authorization expired.');
    const { response, data } = await post('token', { client_id: 'flight-cli', device_code: device.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    if (response.ok) {
      if (data?.token_type !== 'Bearer' || typeof data.access_token !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(data.access_token)
        || !Number.isInteger(data.expires_in) || data.expires_in < 1 || data.expires_in > 3600) throw new Error('Invalid CLI session response.');
      const token = data.access_token;
      return { token, revoke: async cleanupSignal => {
        const result = await fetch(`${origin}/api/account/cli-session`, { method: 'DELETE', redirect: 'error',
          headers: { authorization: `Bearer ${token}` }, signal: cleanupSignal ?? AbortSignal.timeout(5000) });
        await result.body?.cancel();
        if (!result.ok && result.status !== 401) throw new Error('CLI session revocation failed.');
      } };
    }
    if (response.status !== 400 || !['authorization_pending', 'slow_down'].includes(data?.error)) throw new Error('Device authorization denied, expired or unavailable.');
    if (data.error === 'slow_down') interval += 5000;
    await (io.sleep ?? ((ms) => delay(ms, undefined, { signal })))(Math.min(interval, Math.max(0, deadline - Date.now())));
  }
}
module.exports = { login };
