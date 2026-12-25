import { adminApi } from './index';

export interface FeatureUsageRow {
  dimension: string;
  key: string;
  count: number;
  lastSeenAt: string;
}

/** 跨功能维度的使用计数（城市搜索 / AI 对话 / MCP / 路线规划），管理端观测用。 */
export function getFeatureUsage(signal?: AbortSignal): Promise<{ rows: FeatureUsageRow[] }> {
  return adminApi.get('/usage', { signal, timeout: 20000 });
}
