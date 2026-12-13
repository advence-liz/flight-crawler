import { readHistoryRetentionConfig } from './history-retention.config';
import { HistoryRetentionService } from './history-retention.service';
import { ServiceUnavailableException } from '@nestjs/common';

describe('history retention operation lifecycle', () => {
  it('is disabled in tests and keeps recovery disabled without changing the checkpoint setting', async () => {
    const service = new HistoryRetentionService();
    expect(service.status()).toMatchObject({ enabled: false, days: 90, checkpointConfiguredDays: 30, recoveryEnabled: false });
    await expect(service.cleanup(false)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await service.onModuleDestroy();
  });
  it('does not start automatic cleanup during test bootstrap', async () => {
    jest.useFakeTimers(); const service = new HistoryRetentionService(); const cleanup = jest.spyOn(service, 'cleanup');
    service.onApplicationBootstrap(); await jest.advanceTimersByTimeAsync(180000);
    expect(cleanup).not.toHaveBeenCalled(); await service.onModuleDestroy(); jest.useRealTimers();
  });
  it('preserves an explicit preview-only setting and rejects work after shutdown', async () => {
    const service = new HistoryRetentionService();
    Reflect.set(service, 'config', readHistoryRetentionConfig({ HISTORY_RETENTION_ENABLED: 'true', HISTORY_RETENTION_DRY_RUN: 'true' }));
    await expect(service.cleanup(false)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await service.onModuleDestroy(); await expect(service.cleanup(true)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
