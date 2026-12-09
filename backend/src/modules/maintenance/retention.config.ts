export function readRetentionConfig(env: NodeJS.ProcessEnv = process.env) {
  const boolean = (key: string, fallback: boolean) => {
    if (env[key] === undefined) return fallback;
    if (env[key] === 'true') return true;
    if (env[key] === 'false') return false;
    throw new Error(`Invalid ${key}`);
  };
  const integer = (key: string, fallback: number, maximum: number) => {
    if (env[key] === undefined) return fallback;
    if (!/^[0-9]+$/.test(env[key]!)) throw new Error(`Invalid ${key}`);
    const value = Number(env[key]);
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`Invalid ${key}`);
    return value;
  };
  return {
    enabled: boolean('DATA_RETENTION_ENABLED', false),
    dryRun: boolean('DATA_RETENTION_DRY_RUN', true),
    conversationDays: integer('DATA_RETENTION_CONVERSATION_DAYS', 30, 3650),
    usageDays: integer('DATA_RETENTION_USAGE_DAYS', 90, 3650),
    logDays: integer('DATA_RETENTION_LOG_DAYS', 30, 3650),
    sqliteWarnBytes: integer('DATA_RETENTION_SQLITE_WARN_MB', 64, 65536) * 1024 ** 2,
    postgresWarnBytes: integer('DATA_RETENTION_POSTGRES_WARN_MB', 400, 65536) * 1024 ** 2,
  };
}

export type RetentionConfig = ReturnType<typeof readRetentionConfig>;
