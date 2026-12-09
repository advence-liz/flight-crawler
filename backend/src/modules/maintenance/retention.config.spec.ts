import { readRetentionConfig } from './retention.config';

const defaults = {
  enabled: false,
  dryRun: true,
  conversationDays: 30,
  usageDays: 90,
  logDays: 30,
  sqliteWarnBytes: 64 * 1024 ** 2,
  postgresWarnBytes: 400 * 1024 ** 2,
};

it('defaults to disabled cleanup with dry-run and bounded retention periods', () => {
  expect(readRetentionConfig({})).toEqual(defaults);
});

it('still defaults to dry-run when cleanup is explicitly enabled', () => {
  expect(readRetentionConfig({ DATA_RETENTION_ENABLED: 'true' })).toEqual({
    ...defaults,
    enabled: true,
  });
});

it('requires an explicit dry-run override before enabled cleanup may delete data', () => {
  expect(readRetentionConfig({
    DATA_RETENTION_ENABLED: 'true',
    DATA_RETENTION_DRY_RUN: 'false',
  })).toEqual({ ...defaults, enabled: true, dryRun: false });
});

it('accepts explicitly disabled cleanup and explicitly enabled dry-run', () => {
  expect(readRetentionConfig({
    DATA_RETENTION_ENABLED: 'false',
    DATA_RETENTION_DRY_RUN: 'true',
  })).toEqual(defaults);
});

it('reads custom day counts and converts warning thresholds from MiB to bytes', () => {
  expect(readRetentionConfig({
    DATA_RETENTION_CONVERSATION_DAYS: '14',
    DATA_RETENTION_USAGE_DAYS: '180',
    DATA_RETENTION_LOG_DAYS: '7',
    DATA_RETENTION_SQLITE_WARN_MB: '128',
    DATA_RETENTION_POSTGRES_WARN_MB: '512',
  })).toEqual({
    ...defaults,
    conversationDays: 14,
    usageDays: 180,
    logDays: 7,
    sqliteWarnBytes: 128 * 1024 ** 2,
    postgresWarnBytes: 512 * 1024 ** 2,
  });
});

const booleans = ['DATA_RETENTION_ENABLED', 'DATA_RETENTION_DRY_RUN'];
for (const setting of booleans) {
  it.each(['', ' ', 'TRUE', 'FALSE', '1', '0', 'yes', 'no', ' true '])(
    `rejects malformed boolean ${setting}=%j`,
    value => {
      expect(() => readRetentionConfig({ [setting]: value })).toThrow(setting);
    },
  );
}

const numericSettings = [
  ['DATA_RETENTION_CONVERSATION_DAYS', 'conversationDays', 3650],
  ['DATA_RETENTION_USAGE_DAYS', 'usageDays', 3650],
  ['DATA_RETENTION_LOG_DAYS', 'logDays', 3650],
  ['DATA_RETENTION_SQLITE_WARN_MB', 'sqliteWarnBytes', 65536],
  ['DATA_RETENTION_POSTGRES_WARN_MB', 'postgresWarnBytes', 65536],
] as const;

for (const [setting, field, maximum] of numericSettings) {
  it.each(['', ' ', 'abc', 'NaN', 'Infinity', '1e2', '0x10', '0', '-1', '1.5', String(maximum + 1)])(
    `rejects invalid numeric setting ${setting}=%j`,
    value => {
      expect(() => readRetentionConfig({ [setting]: value })).toThrow(setting);
    },
  );

  it.each([1, maximum])(`accepts inclusive boundaries for ${setting}: %i`, value => {
    const result = readRetentionConfig({ [setting]: String(value) });
    expect(result[field]).toBe(value * (field.endsWith('Bytes') ? 1024 ** 2 : 1));
  });
}

it.each([...booleans, ...numericSettings.map(([setting]) => setting)])(
  'names the invalid setting without echoing its arbitrary contents: %s',
  setting => {
    const input = 'synthetic-private-input\nuntrusted-details';
    let caught: unknown;
    try {
      readRetentionConfig({ [setting]: input });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(setting);
    expect((caught as Error).message).not.toContain('synthetic-private-input');
    expect((caught as Error).message).not.toContain('untrusted-details');
  },
);
