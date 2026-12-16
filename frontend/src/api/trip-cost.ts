export type TripQuestionCost = {
  estimatedNanoCny: number;
  accountedNanoCny: number;
  attempts: number;
  status: 'settled' | 'pending' | 'unknown';
};
export type TripCostSummary = {
  questionCount: number;
  settledQuestionCount: number;
  unknownQuestionCount: number;
  pendingQuestionCount: number;
  totalEstimatedNanoCny: number;
  totalAccountedNanoCny: number;
  averageEstimatedNanoCny: number | null;
};
export type TripCostWindow = { days: number; timezone: string; startDate: string; endDate: string };
export type TripQuestionCostRow = { questionId: string; messageId: string | null; userId: string; source: 'user' | 'regression'; startedAt: string; cost: TripQuestionCost };
export type AllTripCosts = TripCostWindow & {
  overall: { attempts: number; totalEstimatedNanoCny: number; totalAccountedNanoCny: number };
  user: TripCostSummary;
  regression: TripCostSummary;
  historicalUnmappedAttemptCount: number;
  users: (TripCostSummary & { userId: string })[];
  questions: TripQuestionCostRow[];
  questionDetailsTruncated: boolean;
};

export function formatNanoCny(value: number | null | undefined) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return '—';
  if (value > 0 && value < 1000) return '<¥0.000001';
  return `¥${(value / 1e9).toFixed(6)}`;
}

export function costActorLabel(userId: string) {
  return userId.startsWith('guest:') ? `游客 ${userId.slice(6, 14)}…` : `${userId.slice(0, 12)}…`;
}

export function costSourceLabel(source: 'user' | 'regression', userId: string) {
  return source === 'regression' ? '回归测试' : userId.startsWith('guest:') ? '游客' : '用户';
}

export function questionCostText(cost: TripQuestionCost | undefined) {
  if (!cost) return '';
  if (cost.status !== 'settled') {
    const state = cost.status === 'pending' ? '结算中' : '用量未确认';
    const known = cost.estimatedNanoCny > 0 ? ` · 已知部分 ${formatNanoCny(cost.estimatedNanoCny)}` : '';
    return `本次${state}${known} · ${cost.attempts} 次模型调用（非免费）`;
  }
  return `本次估算 ${formatNanoCny(cost.estimatedNanoCny)} · ${cost.attempts} 次模型调用`;
}
