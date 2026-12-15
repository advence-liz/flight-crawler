// Specs that share the disposable PostgreSQL database, public/trip_chat tables or global DDL.
// Keep this list in sync with backend/scripts/test-config.test.cjs, which scans for database use.
module.exports = Object.freeze([
  'modules/maintenance/checkpoint-pruning.spec.ts',
  'modules/maintenance/history-retention.postgres.spec.ts',
  'modules/maintenance/retention.postgres.spec.ts',
  'modules/route/flight-mcp.spec.ts',
  'modules/route/trip-ai-budget.spec.ts',
  'modules/route/trip-conversation-history-postgres.spec.ts',
  'modules/route/trip-conversation.service.spec.ts',
  'modules/route/trip-question-cost.spec.ts',
  'modules/route/trip-stream-journal.postgres.spec.ts',
  'modules/route/trip-stream-replay.spec.ts',
  'modules/route/trip-stream.integration.spec.ts',
  'modules/route/trip-workbench.spec.ts',
]);
