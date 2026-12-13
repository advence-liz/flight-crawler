import { readHistoryRetentionConfig } from './history-retention.config';

describe('90-day history retention configuration', () => {
  it('enables the authorized production policy, without enabling test/development cleanup', () => {
    expect(readHistoryRetentionConfig({ NODE_ENV: 'production' })).toEqual({ enabled: true, dryRun: false, days: 90, maxThreads: 50, maxTurns: 100 });
    expect(readHistoryRetentionConfig({ NODE_ENV: 'test' }).enabled).toBe(false);
    expect(readHistoryRetentionConfig({}).enabled).toBe(false);
  });
  it('supports an explicit off switch and preview-only operation', () => {
    expect(readHistoryRetentionConfig({ NODE_ENV: 'production', HISTORY_RETENTION_ENABLED: 'false', HISTORY_RETENTION_DRY_RUN: 'true' })).toMatchObject({ enabled: false, dryRun: true, days: 90 });
  });
  it.each(['1', 'TRUE', 'yes', ''])('rejects ambiguous switches %s', value => {
    expect(() => readHistoryRetentionConfig({ HISTORY_RETENTION_ENABLED: value })).toThrow('Invalid history retention configuration');
    expect(() => readHistoryRetentionConfig({ HISTORY_RETENTION_DRY_RUN: value })).toThrow('Invalid history retention configuration');
  });
});
