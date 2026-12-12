import api, { adminApi } from './index';
import type { Pageview } from '@/analytics/pageview';

export interface AnalyticsCount { pv: number; uv: number }
export interface AnalyticsSummary extends AnalyticsCount {
  startDate: string;
  endDate: string;
  timezone: string;
  daily: Array<AnalyticsCount & { date: string }>;
  pages: Array<AnalyticsCount & { path: string }>;
  sources: Array<AnalyticsCount & { referrer: string }>;
}

export function sendPageview(event: Pageview): Promise<unknown> {
  return api.post('/analytics/pageview', event, { timeout: 4000 });
}

export function getAnalyticsSummary(startDate: string, endDate: string, signal: AbortSignal): Promise<AnalyticsSummary> {
  return adminApi.get('/analytics/summary', { params: { startDate, endDate }, signal, timeout: 15000 });
}
