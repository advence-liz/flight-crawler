import type { AiTripResults, TripAgentReply, TripSearchCriteria } from './ai-trip';
import type { AllTripCosts } from './trip-cost';
import { anyAbortSignal, timeoutAbortSignal } from './abort-signal';

export const getTripCosts = (signal?: AbortSignal) => request<AllTripCosts>('/routes/ai-trip/costs', 'GET', undefined, 15_000, signal);

export type LoginOptions = { email: boolean; github: boolean; google: boolean; password?: boolean };
export type SiteAccount = { name: string; email: string; emailVerified?: boolean; hasToken: boolean; isAdmin: boolean; mcpEnabled: boolean };
export const MCP_ENDPOINT = 'https://flight-crawler.onrender.com/api/mcp';
export class SiteRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// Account authentication is same-origin so browsers accept the HttpOnly session cookie.
async function request<T>(path: string, method = 'GET', data?: object, timeout = 15_000, signal?: AbortSignal): Promise<T> {
  const timeoutSignal = timeoutAbortSignal(timeout);
  const response = await fetch(`/api${path}`, { method, credentials: 'same-origin', cache: 'no-store',
    signal: signal ? anyAbortSignal(signal, timeoutSignal) : timeoutSignal, ...(data !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }) });
  if (response.status === 204) return undefined as T;
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new SiteRequestError(response.status, typeof result.message === 'string' ? result.message : '请求失败');
  return result as T;
}
export const getLoginOptions = (signal?: AbortSignal) => request<LoginOptions>('/account/status', 'GET', undefined, 15_000, signal);
export const getSiteAccount = (signal?: AbortSignal) => request<SiteAccount>('/account', 'GET', undefined, 15_000, signal);
export type PasswordRecoveryResult = { ok: boolean; recoveryCodes: string[] };
export const signUpPassword = (email: string, password: string, name: string) => request<PasswordRecoveryResult>('/auth/sign-up/email', 'POST', { email, password, name });
export const signInPassword = (email: string, password: string) => request<{ ok: boolean }>('/auth/sign-in/email', 'POST', { email, password });
export const rotateRecoveryCodes = (password: string) => request<{ recoveryCodes: string[] }>('/auth/password/recovery-codes', 'POST', { password });
export const resetPasswordWithCode = (email: string, code: string, newPassword: string) => request<PasswordRecoveryResult>('/auth/password/reset', 'POST', { email, code, newPassword });
export const beginPasswordGithubRecovery = (email: string) => request<{ url: string }>('/auth/password/github', 'POST', { email });
export const getPasswordRecoveryProof = (signal?: AbortSignal) => request<{ ready: boolean; email?: string }>('/auth/password/proof', 'GET', undefined, 15_000, signal);
export const completePasswordGithubRecovery = (newPassword: string) => request<PasswordRecoveryResult>('/auth/password/github/complete', 'POST', { newPassword });
export const sendEmailCode = (email: string) => request('/auth/email-otp/send-verification-otp', 'POST', { email, type: 'sign-in' });
export const enterEmailCode = (email: string, otp: string) => request('/auth/sign-in/email-otp', 'POST', { email, otp });
export const beginSocialLogin = (provider: 'github' | 'google') => {
  const home = location.origin + location.pathname;
  return request<{ url: string }>('/auth/sign-in/social', 'POST', { provider, callbackURL: `${home}#/account`, errorCallbackURL: `${home}?login=error#/account` });
};
export const signOutSite = () => request('/auth/sign-out', 'POST', {});
export const reviewCliAuthorization = (code: string, signal: AbortSignal) =>
  request<{ client_id: string; user_code: string; status: string }>(`/auth/device?user_code=${encodeURIComponent(code)}`, 'GET', undefined, 15000, signal);
export const decideCliAuthorization = (code: string, approve: boolean) =>
  request(`/auth/device/${approve ? 'approve' : 'deny'}`, 'POST', { userCode: code });
export const issueOwnMcpToken = () => request<{ token: string }>('/account/mcp/token', 'POST', {});
export const revokeOwnMcpToken = () => request<void>('/account/mcp/token', 'DELETE');
export type TripConversationTurn = { message: { id: string; text: string }; reply: TripAgentReply };
export type TripConversationSession = { id: string; title: string; group: string; archived: boolean; expired?: boolean; createdAt: string; updatedAt: string };
export type TripConversationPage = { sessionId: string | null; session: TripConversationSession | null; turns: TripConversationTurn[]; hasMore: boolean; before: number | null };
export type TripSessionFilters = { q?: string; archived?: boolean; group?: string };
export type TripPlan = { id: string; title: string; notes: string; revision: number; createdAt: string; updatedAt: string;
  sourceMessageId: string; city: string; criteria: TripSearchCriteria; option: AiTripResults['destinations'][number];
  crawledAt: string | null; unverifiedConstraints: string[] };
const tripConversation = '/routes/ai-trip/conversation';
export const getTripConversation = (signal?: AbortSignal, page: { sessionId?: string; before?: number } = {}) => {
  const query = new URLSearchParams();
  if (page.sessionId) query.set('sessionId', page.sessionId);
  if (page.before !== undefined) query.set('before', String(page.before));
  return request<TripConversationPage>(`${tripConversation}${query.size ? `?${query}` : ''}`, 'GET', undefined, 15_000, signal);
};
export const getTripConversationSessions = (offset = 0, signal?: AbortSignal, filters: TripSessionFilters = {}) => {
  const query = new URLSearchParams({ offset: String(offset) });
  if (filters.q) query.set('q', filters.q);
  if (filters.archived !== undefined) query.set('archived', String(filters.archived));
  if (filters.group) query.set('group', filters.group);
  return request<{ sessions: TripConversationSession[]; nextOffset: number | null }>(`/routes/ai-trip/conversations?${query}`, 'GET', undefined, 15_000, signal);
};
export const sendTripMessage = (message: TripConversationTurn['message'] & { sessionId?: string | null }, signal?: AbortSignal) =>
  request<TripConversationTurn & { sessionId: string }>(tripConversation, 'POST', message, 65_000, signal);
const guestTripConversation = '/routes/ai-trip/guest/conversation';
export const getGuestTripConversation = (signal?: AbortSignal) =>
  request<TripConversationPage>(guestTripConversation, 'GET', undefined, 15_000, signal);
export const sendGuestTripMessage = (message: TripConversationTurn['message'] & { sessionId?: string | null }, signal?: AbortSignal) =>
  request<TripConversationTurn & { sessionId: string }>(guestTripConversation, 'POST', message, 65_000, signal);
export const resetTripConversation = () => request<void>(tripConversation, 'DELETE');
const sessionPath = (id: string) => `/routes/ai-trip/conversations/${encodeURIComponent(id)}`;
export const resumeTripConversation = (id: string, signal?: AbortSignal) =>
  request<TripConversationPage>(`${sessionPath(id)}/resume`, 'POST', {}, 15_000, signal);
export const updateTripSession = (id: string, patch: Partial<Pick<TripConversationSession, 'title' | 'group' | 'archived'>>) =>
  request<TripConversationSession>(sessionPath(id), 'PATCH', patch);
export const getTripPlans = (id: string, offset = 0, signal?: AbortSignal) =>
  request<{ plans: TripPlan[]; nextOffset: number | null }>(`${sessionPath(id)}/plans?offset=${offset}`, 'GET', undefined, 15_000, signal);
export const saveTripPlan = (id: string, input: { messageId: string; city: string }) =>
  request<TripPlan>(`${sessionPath(id)}/plans`, 'POST', input);
export const updateTripPlan = (id: string, planId: string, patch: { revision: number; title?: string; notes?: string }) =>
  request<TripPlan>(`${sessionPath(id)}/plans/${encodeURIComponent(planId)}`, 'PATCH', patch);


export type TripLabInput = Pick<TripSearchCriteria, 'origin' | 'destination' | 'startDate' | 'endDate' | 'card' | 'maxTransfers' | 'returnDepartAfter'>;
export type TripLabGraph = { outcome: 'matches' | 'no_matches' | 'outside_coverage'; criteria: TripSearchCriteria;
  results: AiTripResults; baseline: AiTripResults; candidateCount: number; steps: string[]; durationMs: number; searchMs: number };
export const runGraphTripLab = (input: TripLabInput, signal: AbortSignal) =>
  request<TripLabGraph>('/routes/trip-lab/graph', 'POST', input, 65_000, signal);
export const runAiTripLab = (prompt: string, signal: AbortSignal) =>
  request<{ reply: TripAgentReply; timings: { modelMs: number | null; searchMs: number | null } }>('/routes/ai-trip/lab-chat', 'POST', { messages: [{ role: 'user', content: prompt }] }, 65_000, signal);

export type AiSettings = { chat: boolean; dailyMessages: number; tracing: boolean; prompt: boolean; credentialsConfigured: boolean; source: 'database' | 'defaults' };
export const getAiSettings = (signal?: AbortSignal) => request<AiSettings>('/admin/ai-settings', 'GET', undefined, 15_000, signal);
export const updateAiSettings = (patch: Partial<Pick<AiSettings, 'chat' | 'dailyMessages' | 'tracing' | 'prompt'>>) =>
  request<AiSettings>('/admin/ai-settings', 'PATCH', patch);
export type AiUsage = { date: string; limitNanoCny: number; accountedNanoCny: number; estimatedNanoCny: number };
export const getAiUsage = (signal?: AbortSignal) => request<AiUsage>('/routes/ai-trip/usage', 'GET', undefined, 15_000, signal);

export const updateAiBudget = (dailyLimitCny: string) =>
  request<void>('/routes/ai-trip/usage', 'PATCH', { dailyLimitCny });

export type CheckpointCleanupDiagnostics = {
  candidateThreads: number; inspectedThreads: number; inspectedCheckpoints: number;
  busyThreads: number; malformedThreads: number; unsupportedThreads: number; oversizedThreads: number;
  noEligibleThreads: number; deferredThreads: number;
} | { passSkipReason: 'busy' | 'missing-tables' };
export type CleanupReport = {
  at: string; status: 'ok' | 'partial' | 'failed'; dryRun: boolean;
  targets: Array<{ id: string; roles: string[]; status: 'ok' | 'unavailable'; skipped: boolean;
    threads: number; checkpoints: number; blobs: number; writes: number; diagnostics?: CheckpointCleanupDiagnostics }>;
};
export type DatabaseBudgetSnapshot = {
  enabled: boolean; scope: 'database-not-neon-project';
  limits: { budgetBytes: number; warningBytes: number; criticalBytes: number };
  policy: { enabled?: boolean; minAgeHours: number; keepLatest: number; maxThreads: number; maxCheckpoints: number; schedule: 'daily' };
  platform: { compute: 'unavailable'; egress: 'unavailable' };
  databases: Array<{ id: string; roles: Array<'chat' | 'usage' | 'budget'>; status: 'ok' | 'unavailable';
    sampledAt?: string; bytes?: number; level: 'ok' | 'warning' | 'critical' | 'unknown';
    tables: Array<{ schema: string; table: string; bytes: number }>; history: Array<{ at: string; bytes: number }>;
    growthBytesPerDay?: number; daysToBudget?: number }>;
  lastCleanup?: CleanupReport;
};
export type CheckpointCleanupRequest = { mode: 'preview' } | { mode: 'apply'; confirm: 'prune-checkpoints' };
export const getDatabaseBudget = (signal?: AbortSignal) =>
  request<DatabaseBudgetSnapshot>('/admin/database-budget', 'GET', undefined, 15_000, signal);
export const cleanupDatabaseCheckpoints = (input: CheckpointCleanupRequest, signal?: AbortSignal) =>
  request<CleanupReport>('/admin/database-budget/checkpoints', 'POST', input, 65_000, signal);
