import { EventEmitter } from 'node:events';
import { CrawlerService } from './crawler.service';
import * as puppeteer from 'puppeteer';
import * as json from './hnair-json';
// The CLI is imported without invoking main(), so it cannot open production databases.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { makeSource } = require('../../../scripts/recover-crawl-coverage.cjs');
jest.mock('puppeteer', () => ({ launch: jest.fn() }));

const original = process.env.CRAWLER_STRATEGY;
afterEach(() => {
  jest.restoreAllMocks();
  if (original === undefined) delete process.env.CRAWLER_STRATEGY;
  else process.env.CRAWLER_STRATEGY = original;
});
function fixture() {
  process.env.CRAWLER_STRATEGY = 'json';
  const context = { newPage: jest.fn().mockResolvedValue({}), close: jest.fn().mockResolvedValue(undefined) };
  const browser = Object.assign(new EventEmitter(), { connected: true, createBrowserContext: jest.fn().mockResolvedValue(context), process: () => null, close: jest.fn().mockResolvedValue(undefined) });
  jest.mocked(puppeteer.launch).mockReset().mockResolvedValue(browser as any);
  const source = makeSource(CrawlerService);
  return { source, browser, context };
}
it('initializes constructor-independent JSON query state for the recovery CLI', async () => {
  const { source, browser, context } = fixture();
  jest.spyOn(json, 'querySchedulePage').mockResolvedValue([]);
  try { await expect(source.query('北京首都', '2026-12-14', new AbortController().signal)).resolves.toEqual([]); }
  finally { await source.stop(); }
  expect(context.close).toHaveBeenCalled();
  expect(browser.close).toHaveBeenCalled();
});
it('cancels active JSON work before closing its source browser', async () => {
  const { source, browser } = fixture();
  let activeSignal!: AbortSignal;
  let begun!: () => void;
  const ready = new Promise<void>(resolve => { begun = resolve; });
  jest.spyOn(json, 'querySchedulePage').mockImplementation(async (_page, _origin, _date, _cards, signal) => {
    activeSignal = signal; begun();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  });
  browser.close.mockImplementation(async () => { expect(activeSignal.aborted).toBe(true); });
  const pending = source.query('北京首都', '2026-12-14', new AbortController().signal);
  const outcome = pending.then(() => undefined, (error: Error) => error);
  await ready;
  await source.stop();
  expect(await outcome).toMatchObject({ message: 'schedule_query_aborted', code: 'schedule_query_aborted' });
});
