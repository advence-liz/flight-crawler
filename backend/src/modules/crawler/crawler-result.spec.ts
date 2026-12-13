import { assertConfirmedExtraction, isSourceQueryRequest, summarizeCoverage } from './crawler-coverage';

it('recognizes observed HNA result-view script chunks, not just guessed XHR endpoints', () => {
  expect(isSourceQueryRequest('https://m.hnair.com/hnams/static/js/9813.a53d50c8.chunk.js', 'script')).toBe(true);
  expect(isSourceQueryRequest('https://m.hnair.com/hnams/static/js/7148.9e12ac0f.chunk.js', 'script')).toBe(true);
  expect(isSourceQueryRequest('https://m.hnair.com/cms/config/standard/suggest/suggest.json', 'xhr')).toBe(false);
  expect(isSourceQueryRequest('https://example.com/api/flight', 'xhr')).toBe(false);
  expect(isSourceQueryRequest('https://m.hnair.com/hnams/flightQuery', 'xhr')).toBe(true);
});

it.each([
  [0, false, false, 0], // Unknown page is not a confirmed empty result.
  [0, true, true, 0], // An HTTP failure cannot be masked by an old empty label.
  [0, true, false, 2], // Real source rows were not parsed.
  [1, false, false, 2], // Partially parsed positive results are also incomplete.
])('rejects failed/unconfirmed/partial extraction %j', (count, empty, failed, rows) => {
  expect(() => assertConfirmedExtraction(Number(count), Boolean(empty), Boolean(failed), Number(rows))).toThrow();
});
it.each([[0, true, false, 0], [2, false, false, 2]])('accepts confirmed extraction %j', (count, empty, failed, rows) => {
  expect(() => assertConfirmedExtraction(Number(count), Boolean(empty), Boolean(failed), Number(rows))).not.toThrow();
});
it('counts missing dates as unqueried even when the returned day says success', () => {
  expect(summarizeCoverage(['宁波'], ['2027-01-04', '2027-01-05'], [{ taskId: 1, date: '2027-01-04', success: true, count: 1, originResults: [{ origin: '宁波', status: 'success', count: 1, attempts: 1 }] }]))
    .toMatchObject({ expected: 2, success: 1, unqueried: 1, complete: false });
});
it('rejects duplicate outcomes rather than silently overwriting them', () => {
  const result = { taskId: 1, date: '2027-01-04', success: true, count: 1, originResults: [{ origin: '宁波', status: 'success' as const, count: 1, attempts: 1 }] };
  expect(summarizeCoverage(['宁波'], ['2027-01-04'], [result, result])).toMatchObject({ invalid: 1, complete: false });
});
