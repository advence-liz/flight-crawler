export const HISTORY_TOMBSTONE_KIND = 'expired-trip-history-v1';
export function isExpiredHistory(value: unknown): boolean {
  return value !== null && typeof value === 'object' && (value as { kind?: string }).kind === HISTORY_TOMBSTONE_KIND;
}
