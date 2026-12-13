export function isSourceQueryRequest(url: string, type: string): boolean {
  try {
    const source = new URL(url);
    if (source.protocol !== 'https:' || source.hostname !== 'm.hnair.com') return false;
    // The observed result page lazy-loads its scripts after Query; it does not necessarily make a flight XHR.
    if (type === 'script') return source.pathname.startsWith('/hnams/static/js/') && source.pathname.endsWith('.js');
    return ['xhr', 'fetch'].includes(type) && /query|flight|able|api/i.test(source.pathname);
  } catch { return false; }
}

export type OriginStatus = 'success' | 'empty' | 'failed' | 'unqueried';
export interface OriginResult {
  origin: string;
  status: OriginStatus;
  count: number;
  attempts: number;
  errorCode?: string;
}
export interface DailyResult {
  taskId: number;
  date: string;
  success: boolean;
  count: number;
  fullySucceeded?: boolean;
  originResults?: OriginResult[];
}

/** Reconstruct coverage from individual outcomes, never from a day's usable flag. */
export function summarizeCoverage(origins: string[], dates: string[], results: DailyResult[]) {
  const pairs = new Map<string, OriginResult>();
  for (const date of dates) for (const origin of origins) {
    pairs.set(JSON.stringify([origin, date]), { origin, status: 'unqueried', count: 0, attempts: 0 });
  }
  const seen = new Set<string>();
  let invalid = 0;
  for (const result of results) for (const row of result.originResults || []) {
    const key = JSON.stringify([row.origin, result.date]);
    if (!pairs.has(key) || seen.has(key) || !['success', 'empty', 'failed', 'unqueried'].includes(row.status)
      || !Number.isInteger(row.count) || row.count < 0 || !Number.isInteger(row.attempts) || row.attempts < 0
      || row.attempts > 2 || (row.status === 'success' && (!row.count || !row.attempts))
      || (row.status === 'empty' && (row.count !== 0 || !row.attempts))
      || (row.status === 'unqueried' && (row.count || row.attempts))) {
      invalid++;
      continue;
    }
    seen.add(key);
    pairs.set(key, row);
  }
  const incompleteSample = [...pairs].filter(([, row]) => row.status === 'failed' || row.status === 'unqueried').slice(0, 20)
    .map(([key, row]) => { const [origin, date] = JSON.parse(key); return { origin, date, status: row.status }; });
  const report = { version: 1, expected: pairs.size, success: 0, empty: 0, failed: 0, unqueried: 0, invalid, incompleteSample, complete: false };
  for (const row of pairs.values()) report[row.status]++;
  report.complete = report.expected > 0 && !report.failed && !report.unqueried && !invalid;
  return report;
}

/** Unknown/failed extraction must never masquerade as a successful empty response. */
export function assertConfirmedExtraction(count: number, explicitEmpty: boolean, queryFailed: boolean, unparsedRows: number) {
  if (queryFailed || unparsedRows > count || (count === 0 && !explicitEmpty)) {
    throw Object.assign(new Error('Flight response is failed or empty result is unconfirmed'), { code: 'CRAWL_RESPONSE_INVALID' });
  }
}
