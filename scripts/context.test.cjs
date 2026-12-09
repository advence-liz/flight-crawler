const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { createServer } = require('node:http');
const { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync, watch } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, dirname } = require('node:path');
const { safeEnv } = require('./project.cjs');
const root = resolve(__dirname, '..');
const cli = process.env.CONTEXT_CLI || 'claude';
const skills = ['dev', 'test', 'ai-dev', 'ops', 'release', 'db', 'data', 'ai-logs'].map(name => `flight-crawler-${name}`).concat('project-self-maintenance');
const cases = [
  ['backend/src/modules/flight/flight.service.ts', 'flight-data'],
  ['backend/src/modules/crawler/crawler.service.ts', 'flight-data'],
  ['backend/src/modules/route/trip-agent.service.ts', 'route-domain'],
  ['backend/auth/site-auth.cjs', 'route-domain'],
  ['frontend/src/pages/TripLab.tsx', 'route-domain'],
  ['frontend/src/pages/Account.tsx', 'route-domain'],
  ['frontend/src/pages/DestinationQuery.tsx', undefined],
];
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const contains = (request, text) => JSON.stringify(request).includes(JSON.stringify(text.trim()).slice(1, -1));

function respond(response, model, content, index) {
  const tool = content.type === 'tool_use';
  const message = { id: `msg_${index}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null,
    stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } };
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const emit = (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  emit('message_start', { type: 'message_start', message });
  emit('content_block_start', { type: 'content_block_start', index: 0, content_block: tool ? { ...content, input: {} } : { type: 'text', text: '' } });
  emit('content_block_delta', { type: 'content_block_delta', index: 0, delta: tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } : { type: 'text_delta', text: content.text } });
  emit('content_block_stop', { type: 'content_block_stop', index: 0 });
  emit('message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  emit('message_stop', { type: 'message_stop' });
  response.end();
}

async function fixture(t, actions, eventCount = 1) {
  const temporary = realpathSync(mkdtempSync(resolve(tmpdir(), 'flight-context-')));
  const project = resolve(temporary, 'project');
  const home = resolve(temporary, 'home');
  mkdirSync(home);
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const copy = file => {
    mkdirSync(dirname(resolve(project, file)), { recursive: true });
    copyFileSync(resolve(root, file), resolve(project, file));
  };
  for (const file of ['CLAUDE.md', '.claude/rules/route-domain.md', '.claude/rules/flight-data.md',
    ...skills.map(name => `.claude/skills/${name}/SKILL.md`), ...cases.map(([file]) => file)]) copy(file);
  const eventsPath = resolve(temporary, 'events.jsonl');
  const hook = resolve(root, 'scripts/context-hook.cjs');
  writeFileSync(resolve(temporary, 'settings.json'), JSON.stringify({ autoMemoryEnabled: false,
    hooks: { InstructionsLoaded: [{ hooks: [{ type: 'command', command: [process.execPath, hook, eventsPath, project].map(quote).join(' '), timeout: 10 }] }] } }));
  let loading;
  const waitForInstructions = () => loading ??= new Promise((resolveEvents, reject) => {
    const check = () => {
      if (!existsSync(eventsPath)) return;
      const text = readFileSync(eventsPath, 'utf8').trim();
      if (!text || !text.endsWith('}')) return;
      const records = text.split('\n').map(line => JSON.parse(line));
      if (records.length >= eventCount) { clearTimeout(timer); watcher.close(); resolveEvents(records); }
    };
    const watcher = watch(temporary, check);
    const timer = setTimeout(() => { watcher.close(); reject(new Error('Instruction hook acknowledgement timed out')); }, 5000);
    check();
  });
  const requests = [];
  let hookError;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/messages?beta=true') {
      response.writeHead(400); return response.end('Unexpected fixture request');
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    requests.push(input);
    const action = actions[requests.length - 1];
    if (!action) await waitForInstructions().catch(error => { hookError = error; });
    respond(response, input.model, action ? { type: 'tool_use', id: `fixture_${requests.length}`, name: action.name,
      input: typeof action.input === 'function' ? action.input(project) : action.input } : { type: 'text', text: 'Fixture complete.' }, requests.length);
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise(resolveClose => { server.closeAllConnections(); server.close(resolveClose); }));
  const env = { ...safeEnv(), HOME: home, CLAUDE_CONFIG_DIR: resolve(home, '.claude'),
    ANTHROPIC_API_KEY: 'local-fixture-not-a-credential', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
  const version = execFileSync(cli, ['--version'], { env, cwd: project, encoding: 'utf8', timeout: 15000 });
  assert(version.startsWith(`${require('../package.json').config.contextCliVersion} `), `Use the pinned context CLI: ${version.trim()}`);
  const child = spawn(cli, ['-p', 'Execute the local protocol fixture.', '--model', 'offline-context-fixture', '--setting-sources', 'project',
    '--settings', resolve(temporary, 'settings.json'), '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', 'Read,Skill',
    '--allowedTools', 'Read,Skill', '--permission-mode', 'dontAsk', '--no-session-persistence', '--max-turns', String(actions.length + 2),
    '--output-format', 'stream-json', '--verbose'], { cwd: project, env, timeout: 45000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let diagnostic = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { diagnostic += chunk; });
  const code = await new Promise((resolveExit, reject) => { child.once('error', reject); child.once('close', resolveExit); });
  assert.equal(code, 0, diagnostic);
  const messages = output.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(messages.at(-1).is_error, false);
  assert.equal(requests.length, actions.length + 1);
  if (hookError) throw hookError;
  const events = await waitForInstructions();
  assert(events.some(event => event.file === 'CLAUDE.md' && event.reason === 'session_start'));
  return { requests, events, messages, project };
}

for (const [file, expected] of cases) {
  test(`real CLI loads only the matching rule after reading ${file}`, { timeout: 65000 }, async t => {
    const { requests, events } = await fixture(t, [{ name: 'Read', input: project => ({ file_path: resolve(project, file), limit: 1 }) }], expected ? 2 : 1);
    assert(contains(requests[0], readFileSync(resolve(root, 'CLAUDE.md'), 'utf8')));
    for (const rule of ['flight-data', 'route-domain']) {
      const { parseInstruction } = require('./project.cjs');
      const { body } = parseInstruction(readFileSync(resolve(root, `.claude/rules/${rule}.md`), 'utf8'), 'rule');
      assert.equal(contains(requests[0], body), false);
      assert.equal(contains(requests[1], body), rule === expected, `Unexpected ${rule} body for ${file}`);
      assert.equal(events.some(event => event.file === `.claude/rules/${rule}.md` && event.reason === 'path_glob_match'
        && event.trigger === file), rule === expected, JSON.stringify(events));
    }
  });
}

test('real CLI discovers repository skills and loads their bodies only on explicit invocation', { timeout: 65000 }, async t => {
  const { requests, messages } = await fixture(t, [{ name: 'Skill', input: { skill: 'flight-crawler-test' } },
    { name: 'Skill', input: { skill: 'project-self-maintenance' } }]);
  const discovered = messages.find(message => message.subtype === 'init').skills;
  for (const name of skills) assert(discovered.includes(name), `Undiscovered skill: ${name}`);
  const { body } = require('./project.cjs').parseInstruction(readFileSync(resolve(root, '.claude/skills/flight-crawler-test/SKILL.md'), 'utf8'), 'skill');
  assert.equal(contains(requests[0], body), false);
  assert.equal(contains(requests[1], body), true);
  const maintenance = require('./project.cjs').parseInstruction(readFileSync(resolve(root, '.claude/skills/project-self-maintenance/SKILL.md'), 'utf8'), 'skill');
  assert.equal(contains(requests[0], maintenance.body), false);
  assert.equal(contains(requests[1], maintenance.body), false);
  assert.equal(contains(requests[2], maintenance.body), true);
});

test('a read-only fixture toolset rejects shell execution without producing its side effect', { timeout: 65000 }, async t => {
  const { requests, messages, project } = await fixture(t, [{ name: 'Bash', input: project => ({ command: `touch ${quote(resolve(project, 'unexpected-write'))}` }) }]);
  assert.deepEqual(messages.find(message => message.subtype === 'init').tools.sort(), ['Read', 'Skill']);
  assert.equal(existsSync(resolve(project, 'unexpected-write')), false);
  assert(requests[1].messages.some(message => message.role === 'user' && Array.isArray(message.content)
    && message.content.some(block => block.type === 'tool_result' && block.is_error)));
});
