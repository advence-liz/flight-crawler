const base = require('./jest.config.js');
const postgresSpecs = require('./jest.postgres-specs.cjs');

/** Shared-database specs run one file at a time to avoid TRUNCATE/schema races. */
module.exports = {
  ...base,
  testMatch: postgresSpecs.map(file => `**/${file}`),
  maxWorkers: 1,
  testTimeout: 60_000,
};
