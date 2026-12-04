import type { AiTripResults, TripAgentReply, TripSearchCriteria } from './ai-trip';

export type LoginOptions = { email: boolean; github: boolean; google: boolean };
export type SiteAccount = { name: string; email: string; hasToken: boolean; isAdmin: boolean; mcpEnabled: boolean };
export const MCP_ENDPOINT = 'https://flight-crawler.onrender.com/api/mcp';
export class SiteRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// Account authentication is same-origin so browsers accept the HttpOnly session cookie.
async function request<T>(path: string, method = 'GET', data?: object, timeout = 15_000, signal?: AbortSignal): Promise<T> {
  const timeoutSignal = AbortSignal.timeout(timeout);
  const response = await fetch(`/api${path}`, { method, credentials: 'same-origin', cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal, ...(data !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }) });
  if (response.status === 204) return undefined as T;
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new SiteRequestError(response.status, typeof result.message === 'string' ? result.message : '请求失败');
  return result as T;
}
export const getLoginOptions = () => request<LoginOptions>('/account/status');
export const getSiteAccount = () => request<SiteAccount>('/account');
export const sendEmailCode = (email: string) => request('/auth/email-otp/send-verification-otp', 'POST', { email, type: 'sign-in' });
export const enterEmailCode = (email: string, otp: string) => request('/auth/sign-in/email-otp', 'POST', { email, otp });
export const beginSocialLogin = (provider: 'github' | 'google') => {
  const home = location.origin + location.pathname;
  return request<{ url: string }>('/auth/sign-in/social', 'POST', { provider, callbackURL: `${home}#/account`, errorCallbackURL: `${home}?login=error#/account` });
};
export const signOutSite = () => request('/auth/sign-out', 'POST', {});
export const issueOwnMcpToken = () => request<{ token: string }>('/account/mcp/token', 'POST', {});
export const revokeOwnMcpToken = () => request<void>('/account/mcp/token', 'DELETE');
export type TripConversationTurn = { message: { id: string; text: string }; reply: TripAgentReply };
const tripConversation = '/routes/ai-trip/conversation';
export const getTripConversation = (signal?: AbortSignal) =>
  request<{ turns: TripConversationTurn[] }>(tripConversation, 'GET', undefined, 15_000, signal);
export const sendTripMessage = (message: TripConversationTurn['message'], signal?: AbortSignal) =>
  request<TripConversationTurn>(tripConversation, 'POST', message, 65_000, signal);
export const resetTripConversation = () => request<void>(tripConversation, 'DELETE');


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
