import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'PUPPETEER_EXECUTABLE_PATH']
  .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));

it('runs real Chrome schedule fixtures outside Jest\'s CommonJS-only VM', () => {
  const result = spawnSync(process.execPath, ['--test', resolve(__dirname, '../../../scripts/test-hnair-json.cjs')], {
    cwd: resolve(__dirname, '../../..'),
    env: { ...env, NODE_ENV: 'test', FLIGHT_IGNORE_ENV_FILE: 'true', DB_DATABASE: ':memory:' },
    encoding: 'utf8', timeout: 90000,
  });
  if (result.status !== 0) throw new Error(`${result.error?.message || ''}\n${result.stdout}\n${result.stderr}`);
  expect(result.status).toBe(0);
}, 100000);
