const { unitWorkers } = require('../scripts/test-workers.cjs');
const base = require('./jest.config.js');
const postgresSpecs = require('./jest.postgres-specs.cjs');
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Non-PostgreSQL specs run in parallel; shared-database specs stay in jest.postgres.config.js. */
module.exports = {
  ...base,
  testPathIgnorePatterns: ['/node_modules/', ...postgresSpecs.map(file => `/src/${escapeRegex(file)}$`)],
  maxWorkers: unitWorkers(),
};
