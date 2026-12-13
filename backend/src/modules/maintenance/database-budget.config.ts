export function readDatabaseBudgetConfig(env: NodeJS.ProcessEnv = process.env) {
  const bool = (key: string, fallback: boolean) => {
    if (env[key] === undefined) return fallback;
    if (env[key] === 'true') return true;
    if (env[key] === 'false') return false;
    throw new Error(`Invalid ${key}`);
  };
  const integer = (key: string, fallback: number, minimum: number, maximum: number) => {
    if (env[key] === undefined) return fallback;
    if (!/^[0-9]+$/.test(env[key]!)) throw new Error(`Invalid ${key}`);
    const value = Number(env[key]);
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`Invalid ${key}`);
    return value;
  };
  const budgetBytes = integer('DATABASE_BUDGET_MB', 768, 1, 65536) * 1024 ** 2;
  const warningBytes = integer('DATABASE_BUDGET_WARNING_MB', 400, 1, 65536) * 1024 ** 2;
  const criticalBytes = integer('DATABASE_BUDGET_CRITICAL_MB', 640, 1, 65536) * 1024 ** 2;
  if (warningBytes >= criticalBytes || criticalBytes >= budgetBytes) throw new Error('Database budget thresholds must increase');
  return {
    enabled: bool('DATABASE_BUDGET_ENABLED', env.NODE_ENV === 'production'),
    pruningEnabled: bool('CHECKPOINT_PRUNING_ENABLED', env.NODE_ENV === 'production'),
    budgetBytes, warningBytes, criticalBytes,
    minAgeHours: integer('CHECKPOINT_MIN_AGE_HOURS', 24, 1, 720),
    keepLatest: integer('CHECKPOINT_KEEP_LATEST', 2, 2, 10),
    maxThreads: integer('CHECKPOINT_MAX_THREADS', 50, 1, 50),
    maxCheckpoints: integer('CHECKPOINT_MAX_DELETE', 1000, 1, 1000),
  };
}
export type DatabaseBudgetConfig = ReturnType<typeof readDatabaseBudgetConfig>;
