export function readHistoryRetentionConfig(env: NodeJS.ProcessEnv = process.env) {
  const flag = (name: string, fallback: boolean) => {
    if (env[name] === undefined) return fallback;
    if (!['true', 'false'].includes(env[name]!)) throw new Error('Invalid history retention configuration');
    return env[name] === 'true';
  };
  return { enabled: flag('HISTORY_RETENTION_ENABLED', env.NODE_ENV === 'production'),
    dryRun: flag('HISTORY_RETENTION_DRY_RUN', false), days: 90, maxThreads: 50, maxTurns: 100 };
}
export type HistoryRetentionConfig = ReturnType<typeof readHistoryRetentionConfig>;
