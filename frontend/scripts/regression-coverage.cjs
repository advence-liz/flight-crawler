const browserSuites = Object.freeze([
  ['account', 'smoke-account.cjs'],
  ['website-analytics', 'smoke-analytics.cjs'],
  ['destination-preview', 'smoke-default-preview.cjs'],
  ['flight-map-navigation', 'smoke-flight-map.cjs'],
  ['guide', 'smoke-guide.cjs'],
  ['oauth-local-provider', 'smoke-oauth.cjs'],
  ['password-auth-ui', 'smoke-password-auth.cjs'],
  ['search-performance', 'smoke-search-speed.cjs'],
  ['share-link', 'smoke-share-link.cjs'],
  ['trip-assistant-ui', 'smoke-trip-agent.cjs'],
  ['trip-streaming-ui', 'smoke-trip-streaming.cjs'],
  ['trip-costs-ui', 'smoke-trip-costs.cjs'],
  ['trip-guest-ui', 'smoke-trip-guest.cjs'],
  ['user-management', 'smoke-user-management.cjs'],
  ['database-budget', 'smoke-database-budget.cjs'],
  ['history-retention', 'smoke-history-retention.cjs'],
]);

// Suites using backend/dist need `backend-build`; suites in `database` need the disposable PG database.
// `shared-pg` marks suites that touch public/trip_chat tables instead of only their own random schema.
const browserSuiteRequirements = Object.freeze({
  account: { needsBackend: false, needsDatabase: false },
  'website-analytics': { needsBackend: false, needsDatabase: false },
  'destination-preview': { needsBackend: false, needsDatabase: false },
  'flight-map-navigation': { needsBackend: false, needsDatabase: false },
  guide: { needsBackend: false, needsDatabase: false },
  'oauth-local-provider': { needsBackend: true, needsDatabase: true },
  'password-auth-ui': { needsBackend: true, needsDatabase: true },
  'search-performance': { needsBackend: false, needsDatabase: false },
  'share-link': { needsBackend: false, needsDatabase: false },
  'trip-assistant-ui': { needsBackend: true, needsDatabase: false },
  'trip-streaming-ui': { needsBackend: true, needsDatabase: false },
  'trip-costs-ui': { needsBackend: true, needsDatabase: true, group: 'shared-pg' },
  'trip-guest-ui': { needsBackend: true, needsDatabase: true },
  'user-management': { needsBackend: true, needsDatabase: true },
  'database-budget': { needsBackend: true, needsDatabase: true, group: 'shared-pg' },
  'history-retention': { needsBackend: true, needsDatabase: true, group: 'shared-pg' },
});

const regressionContractTests = Object.freeze([
  'frontend/scripts/friendly-links.test.cjs',
  'frontend/scripts/share-links.test.cjs',
  'frontend/scripts/trip-streaming.test.cjs',
  'frontend/scripts/trip-agent-ux.test.cjs',
  'frontend/scripts/trip-cost.test.cjs',
  'frontend/scripts/database-budget.test.cjs',
  'frontend/scripts/history-retention.test.cjs',
  'frontend/scripts/password-auth.test.cjs',
  'frontend/scripts/regression-coverage.test.cjs',
  'frontend/scripts/regression-mcp.test.mjs',
  'frontend/scripts/regression-snapshot.test.mjs',
  'frontend/scripts/regression-production-auth.test.mjs',
  'frontend/scripts/trip-regression-workflow.test.mjs',
]);

function assertDisposableDatabase(input) {
  const url = new URL(input);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1'
    || url.pathname !== '/flight_regression_test' || url.search || url.hash) {
    throw new Error('Use a dedicated local PostgreSQL database named flight_regression_test on 127.0.0.1');
  }
  return url.href;
}

function stepStatus(result) {
  return result ? (result.status === 0 && !result.error && !result.signal ? 'passed' : 'failed') : 'not_run';
}

function browserSuiteRequirementsFor(name) {
  const requirements = browserSuiteRequirements[name];
  if (!requirements) throw new Error(`Unknown browser suite: ${name}`);
  return requirements;
}

module.exports = {
  browserSuites,
  browserSuiteRequirements,
  browserSuiteRequirementsFor,
  regressionContractTests,
  assertDisposableDatabase,
  stepStatus,
};
