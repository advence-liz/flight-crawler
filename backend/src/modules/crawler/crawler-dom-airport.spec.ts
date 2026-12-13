import { CrawlerService } from './crawler.service';

function fixture() {
  let selected: string | undefined;
  const rows = [{ code: 'CNI', text: '大连长海机场' }, { code: 'DLC', text: '大连周水子机场' }].map(value => ({
    textContent: value.text,
    querySelectorAll: () => [{ textContent: value.text }],
    querySelector: () => ({ textContent: value.text }),
    getBoundingClientRect: () => ({ height: 1 }),
    click: () => { selected = value.code; },
  }));
  const document = { querySelector: () => ({ click() {} }), querySelectorAll: () => rows };
  const evaluate = (fn: (...args: any[]) => any, ...args: any[]) => {
    const previous = (global as any).document;
    (global as any).document = document;
    try { return fn(...args); } finally { (global as any).document = previous; }
  };
  const page = { click: jest.fn(async () => {}), keyboard: { type: jest.fn() },
    evaluate: jest.fn(async (fn, ...args) => evaluate(fn, ...args)),
    waitForFunction: jest.fn(async (fn, _options, ...args) => { if (!evaluate(fn, ...args)) throw new Error('missing_airport'); }),
    waitForSelector: jest.fn(async () => {}),
  };
  const service: any = Object.create(CrawlerService.prototype);
  service.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  service.pause = jest.fn();
  service.selectCityFromDropdown = jest.fn(async () => { selected = 'CNI'; return true; });
  const selection = { code: 'DLC', aliases: [{ code: 'DLC', label: '大连' }, { code: 'DLC', label: '大连周水子' }, { code: 'CNI', label: '大连长海' }] };
  return { page, service, selection, selected: () => selected };
}

it('DOM chooses DLC for 大连, never the first substring match CNI', async () => {
  const { page, service, selection, selected } = fixture();
  await expect(service.selectOrigin(page, '大连', Promise.resolve({ selection, error: undefined }))).resolves.toBe(true);
  expect(selected()).toBe('DLC');
  expect(service.selectCityFromDropdown).not.toHaveBeenCalled();
});
it('does not fall back to a guessed airport when metadata fails', async () => {
  const { page, service, selected } = fixture();
  await expect(service.selectOrigin(page, '大连', Promise.resolve({ selection: undefined, error: new Error('invalid_airports') }))).resolves.toBe(false);
  expect(selected()).toBeUndefined();
  expect(service.selectCityFromDropdown).not.toHaveBeenCalled();
});
