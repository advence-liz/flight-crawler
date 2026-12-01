import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const repo = 'advence-liz/flight-crawler';
const workflowNames = new Set(['Flight regression', 'Trip regression']);
const launch = promisify(execFile);

export function dispatchArgs(suite) {
  const modes = { safe: 'all-safe', isolated: 'isolated', 'production-readonly': 'production-readonly',
    'snapshot-audit': 'snapshot-audit', 'production-mcp': 'production-mcp', 'oauth-start': 'oauth-start' };
  if (suite !== 'trip' && !Object.hasOwn(modes, suite)) throw new Error('Unknown regression suite');
  const args = ['workflow', 'run', suite === 'trip' ? 'trip-regression.yml' : 'flight-regression.yml', '--repo', repo, '--ref', 'main'];
  return suite === 'trip' ? args : [...args, '-f', `suite=${modes[suite]}`];
}

export function runIdArg(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value)) throw new Error('Expected a numeric run ID');
  return value;
}

export function parseRunId(stdout) {
  const prefix = `https://github.com/${repo}/actions/runs/`;
  const url = stdout.trim();
  if (!url.startsWith(prefix)) throw new Error('Dispatch did not return a run URL; check Actions before retrying');
  return runIdArg(url.slice(prefix.length));
}

async function start() {
  const require = createRequire(new URL('../../backend/package.json', import.meta.url));
  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
  const { z } = require('zod/v4');
  const server = new McpServer({ name: 'flight-regression', version: '1.0.0' });
  let dispatching = false;
  async function gh(args, { dispatch = false } = {}) {
    try {
      const env = { ...process.env, GH_PROMPT_DISABLED: '1' };
      const account = process.env.FLIGHT_REGRESSION_GH_USER;
      if (dispatch && account) {
        if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(account)) throw new Error('Invalid GitHub account');
        const { stdout } = await launch('gh', ['auth', 'token', '--hostname', 'github.com', '--user', account],
          { timeout: 5000, maxBuffer: 4096, env });
        if (!stdout.trim()) throw new Error('GitHub account is not logged in');
        env.GH_TOKEN = stdout.trim();
      }
      const { stdout } = await launch('gh', args, { timeout: 15000, maxBuffer: 256_000, env });
      return stdout;
    } catch { throw new Error('GitHub CLI request failed; verify access and workflow status before retrying'); }
  }
  const output = data => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
  server.registerTool('run_regression', {
    description: 'Dispatch a fixed suite on main. safe runs isolated and production read-only checks; trip uses paid model calls; production-mcp uses the fixture quota; oauth-start only checks the authorization entry point.',
    inputSchema: { suite: z.enum(['safe', 'isolated', 'production-readonly', 'snapshot-audit', 'production-mcp', 'oauth-start', 'trip']) },
  }, async ({ suite }) => {
    if (dispatching) throw new Error('A dispatch is already in progress');
    dispatching = true;
    try {
      const runId = parseRunId(await gh(dispatchArgs(suite), { dispatch: true }));
      return output({ runId, suite, url: `https://github.com/${repo}/actions/runs/${runId}` });
    } finally { dispatching = false; }
  });
  server.registerTool('get_regression_result', {
    description: 'Read state and job outcomes for this project’s on-demand regression run. Per-case evidence is in the linked Actions summary.',
    inputSchema: { runId: z.string() }, annotations: { readOnlyHint: true },
  }, async ({ runId }) => {
    const run = JSON.parse(await gh(['run', 'view', runIdArg(runId), '--repo', repo, '--json', 'status,conclusion,headSha,headBranch,event,workflowName,url,jobs']));
    if (!workflowNames.has(run.workflowName) || run.event !== 'workflow_dispatch' || run.headBranch !== 'main') {
      throw new Error('Run is not a supported main-branch regression');
    }
    return output({ status: run.status, conclusion: run.conclusion, sha: run.headSha, url: run.url,
      jobs: run.jobs.map(({ name, status, conclusion }) => ({ name, status, conclusion })) });
  });
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  start().catch(() => { console.error('Could not start flight regression MCP'); process.exitCode = 1; });
}
