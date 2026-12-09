import { CrawlerService } from './crawler.service';

describe('crawler delays without deprecated browser APIs', () => {
  it.each([
    { scale: 0.5, milliseconds: 300, minimum: 140 },
    { scale: 0.01, milliseconds: 10, minimum: 90 },
  ])('preserves scaling and the 100ms floor for $milliseconds ms at $scale', async ({ scale, milliseconds, minimum }) => {
    const started = performance.now();
    await expect(Reflect.apply(CrawlerService.prototype['pause'], { waitScale: scale }, [milliseconds])).resolves.toBeUndefined();
    expect(performance.now() - started).toBeGreaterThanOrEqual(minimum);
  });
});
