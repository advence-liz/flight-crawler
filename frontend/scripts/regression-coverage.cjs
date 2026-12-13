const browserSuites = Object.freeze([
  ['account', 'smoke-account.cjs'],
  ['website-analytics', 'smoke-analytics.cjs'],
  ['destination-preview', 'smoke-default-preview.cjs'],
  ['flight-map-navigation', 'smoke-flight-map.cjs'],
  ['guide', 'smoke-guide.cjs'],
  ['oauth-local-provider', 'smoke-oauth.cjs'],
  ['password-auth-ui', 'smoke-password-auth.cjs'],
  ['search-performance', 'smoke-search-speed.cjs'],
  ['trip-assistant-ui', 'smoke-trip-agent.cjs'],
  ['trip-streaming-ui', 'smoke-trip-streaming.cjs'],
  ['trip-costs-ui', 'smoke-trip-costs.cjs'],
  ['user-management', 'smoke-user-management.cjs'],
  ['database-budget', 'smoke-database-budget.cjs'],
  ['history-retention', 'smoke-history-retention.cjs'],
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

module.exports = { browserSuites, assertDisposableDatabase, stepStatus };
