import { readDatabaseBudgetConfig } from './database-budget.config';

it('defaults production to daily narrow maintenance, but leaves local development disabled', () => {
  expect(readDatabaseBudgetConfig({ NODE_ENV: 'production' })).toMatchObject({ enabled: true, pruningEnabled: true, minAgeHours: 24, keepLatest: 2, maxThreads: 50, maxCheckpoints: 1000 });
  expect(readDatabaseBudgetConfig({ NODE_ENV: 'test' })).toMatchObject({ enabled: false, pruningEnabled: false });
  const config = readDatabaseBudgetConfig({ NODE_ENV: 'production' });
  expect(config.warningBytes).toBeLessThan(config.criticalBytes);
  expect(config.criticalBytes).toBeLessThan(config.budgetBytes);
});

it('validates limits and permits explicitly disabling production cleanup', () => {
  expect(readDatabaseBudgetConfig({ NODE_ENV: 'production', DATABASE_BUDGET_ENABLED: 'false', CHECKPOINT_PRUNING_ENABLED: 'false' })).toMatchObject({ enabled: false, pruningEnabled: false });
  for (const patch of [
    { DATABASE_BUDGET_MB: '0' }, { DATABASE_BUDGET_MB: 'abc' }, { DATABASE_BUDGET_ENABLED: 'yes' },
    { CHECKPOINT_KEEP_LATEST: '1' }, { CHECKPOINT_MIN_AGE_HOURS: '0' }, { CHECKPOINT_MAX_DELETE: '10001' },
    { DATABASE_BUDGET_WARNING_MB: '800' }, { DATABASE_BUDGET_CRITICAL_MB: '900' },
  ]) expect(() => readDatabaseBudgetConfig(patch)).toThrow();
});
