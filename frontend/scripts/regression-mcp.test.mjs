import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dispatchArgs, parseRunId, runIdArg } from './regression-mcp.mjs';

test('permits only fixed main-branch suites and requires opt-in for the paid lane', () => {
  assert.deepEqual(dispatchArgs('safe'), ['workflow', 'run', 'flight-regression.yml', '--repo', 'advence-liz/flight-crawler', '--ref', 'main', '-f', 'suite=all-safe']);
  assert.equal(dispatchArgs('trip')[2], 'trip-regression.yml');
  for (const mode of ['snapshot-audit', 'production-mcp', 'oauth-start']) {
    assert.equal(dispatchArgs(mode).at(-1), `suite=${mode}`);
  }
  for (const name of ['other.yml', '--ref=evil', 'all', undefined]) assert.throws(() => dispatchArgs(name));
});

test('accepts only numeric run IDs and exact repository dispatch URLs', () => {
  assert.equal(parseRunId('https://github.com/advence-liz/flight-crawler/actions/runs/46609230511\n'), '46609230511');
  assert.throws(() => parseRunId('https://github.com/other/project/actions/runs/123'));
  for (const value of ['--log', '123?x', '0', '1\n']) assert.throws(() => runIdArg(value));
});

test('negotiates over stdio and exposes only the two regression tools', { timeout: 10_000 }, async () => {
  const require = createRequire(new URL('../../backend/package.json', import.meta.url));
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'regression-fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('./regression-mcp.mjs', import.meta.url))] });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_regression_result', 'run_regression']);
    const invalid = await client.callTool({ name: 'get_regression_result', arguments: { runId: '--log' } });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /Expected a numeric run ID/);
  } finally { await client.close(); }
});
