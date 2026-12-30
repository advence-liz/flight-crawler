import type { ChatTransport, UIMessage, UIMessageChunk } from 'ai';
import { getGuestTripConversation, getTripConversation, sendGuestTripMessage, sendTripMessage, SiteRequestError, type TripConversationTurn } from './site-auth';
import { anyAbortSignal, timeoutAbortSignal } from './abort-signal';
import type { TripAgentReply } from './ai-trip';
import type { TripProcessStep } from '../utils/trip-process';

export type TripChatUiMessage = UIMessage<{ sessionId: string | null }, {
  'flight-search': TripAgentReply;
  'trip-progress': { stage: 'searching' | 'answering' | 'recovering' };
  'trip-process': { steps: TripProcessStep[] };
}>;

export function tripMessageText(message: TripChatUiMessage) {
  const final = message.parts.find(part => part.type === 'data-flight-search' && typeof part.data.text === 'string');
  if (final?.type === 'data-flight-search') return final.data.text;
  return message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
}

export function restoreTripMessages(turns: TripConversationTurn[]): TripChatUiMessage[] {
  return turns.flatMap(({ message, reply }): TripChatUiMessage[] => [
    { id: message.id, role: 'user', parts: [{ type: 'text', text: message.text }] },
    { id: `reply-${message.id}`, role: 'assistant', parts: [{ type: 'text', text: reply.text }, { type: 'data-flight-search', data: reply }] },
  ]);
}

type Result = TripConversationTurn & { sessionId: string };
type Dependencies = { fetch: typeof fetch; send: typeof sendTripMessage; get?: typeof getTripConversation;
  paths?: { stream?: string; replay?: string }; replay?: boolean };
class StreamInterrupted extends Error {}
class ReplayUnavailable extends StreamInterrupted {}
const MAX_EVENT = 2 * 1024 * 1024;
const TOOL_LABELS: Record<string, string> = {
  search_round_trips: '查询航班快照', get_weather: '气象核验', get_flight_data_coverage: '查询数据覆盖',
  get_travel_calendar: '核算请假日期', update_trip_requirements: '更新行程要求', update_travel_memory: '更新旅行偏好',
};
const TOOL_OUTCOMES = new Set(['ok', 'empty', 'excluded', 'unverified', 'error']);
const cleanToolSummary = (value: string) => value.split('')
  .map(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? ' ' : char)
  .join('').replace(/\s+/g, ' ').trim().slice(0, 160);
type ToolPayload = { id: string; name: string; label?: unknown; status: 'running' | 'completed' | 'failed'; summary: string; outcome?: unknown };

// Same-origin fetch preserves HttpOnly authentication; accepted requests are NEVER POSTed again.
export function createTripChatTransport(dependencies: Dependencies): ChatTransport<TripChatUiMessage> {
  let active: AbortController | undefined;
  return {
    async sendMessages({ messages, abortSignal }) {
      const message = messages[messages.length - 1];
      if (message?.role !== 'user') throw new Error('Missing user message');
      active?.abort(new Error('请求已切换'));
      const operation = new AbortController(); active = operation;
      const input = { id: message.id, text: tripMessageText(message), sessionId: message.metadata?.sessionId ?? null };
      const signal = anyAbortSignal(operation.signal, timeoutAbortSignal(65_000), ...(abortSignal ? [abortSignal] : []));
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let cancelled = false;
      return new ReadableStream<UIMessageChunk>({
        async start(controller) {
          let started = false, textStarted = false, receivedText = false, complete = false;
          let emitted = 0, emittedBytes = 0, readBytes = 0, frames = 0, cursor = 0, sequenced = false;
          let actualSession = input.sessionId;
          let steps: TripProcessStep[] = [];
          let sawTool = false, pendingPlan = false;
          const emit = (chunk: UIMessageChunk) => {
            signal.throwIfAborted();
            if (cancelled || active !== operation) throw new Error('已停止等待');
            emittedBytes += JSON.stringify(chunk).length;
            if (++emitted > 8192 || emittedBytes > 8 * 1024 * 1024) throw new Error('流式响应过大，请重新加载对话');
            controller.enqueue(chunk);
          };
          const begin = () => {
            if (!started) { emit({ type: 'start', messageId: `reply-${message.id}`, messageMetadata: { sessionId: input.sessionId } }); started = true; }
          };
          const process = () => { if (steps.length) emit({ type: 'data-trip-process', id: 'trip-process', data: { steps: steps.map(step => ({ ...step })) } }); };
          const applyTool = (event: ToolPayload) => {
            const id = `tool-${event.id}`;
            const label = (typeof event.label === 'string' && event.label.trim() ? event.label : TOOL_LABELS[event.name] ?? '工具执行').slice(0, 40);
            const detail = typeof event.summary === 'string' ? cleanToolSummary(event.summary) : '';
            const outcome = typeof event.outcome === 'string' && TOOL_OUTCOMES.has(event.outcome) ? event.outcome as TripProcessStep['outcome'] : undefined;
            sawTool = true;
            if (event.status === 'running') {
              let next = steps.map(step => step.status === 'running' ? { ...step, status: 'completed' as const } : step);
              // The model's intermediate planning round is not a separate timeline step.
              if (pendingPlan && next.length && next[next.length - 1].id.startsWith('answering-')) next = next.slice(0, -1);
              pendingPlan = false;
              const existing = next.findIndex(step => step.id === id);
              const step: TripProcessStep = { id, label, status: 'running', detail: detail || undefined, ...(outcome ? { outcome } : {}) };
              steps = existing >= 0 ? next.map((item, index) => index === existing ? { ...item, ...step } : item) : [...next, step];
            } else {
              pendingPlan = false;
              const existing = steps.findIndex(step => step.id === id);
              if (existing >= 0) {
                steps = steps.map((step, index) => index === existing
                  ? { ...step, status: event.status, detail: detail || step.detail, ...(outcome ? { outcome } : {}) } : step);
              } else {
                steps = [...steps.map(step => step.status === 'running' ? { ...step, status: 'completed' as const } : step),
                  { id, label, status: event.status, detail: detail || undefined, ...(outcome ? { outcome } : {}) }];
              }
            }
            process();
          };
          const text = (delta: string) => {
            begin();
            if (!textStarted) { emit({ type: 'text-start', id: 'trip-answer' }); textStarted = true; }
            emit({ type: 'text-delta', id: 'trip-answer', delta }); receivedText = true;
          };
          const finish = (result: Pick<Result, 'reply' | 'sessionId'>) => {
            if (!result.reply || typeof result.reply.text !== 'string' || typeof result.sessionId !== 'string') throw new StreamInterrupted('无效的完成结果');
            if (actualSession && actualSession !== result.sessionId) throw new Error('会话已切换，请重新加载');
            begin();
            if (!receivedText) text(result.reply.text);
            if (textStarted) emit({ type: 'text-end', id: 'trip-answer' });
            steps = steps.map(step => ({ ...step, status: 'completed' }));
            if (sawTool && !steps[steps.length - 1]?.id.startsWith('answering-')) {
              steps = [...steps, { id: `answering-${steps.length}`, label: '整理回答', status: 'completed' }];
            }
            process();
            // Authoritative persisted reply replaces partial text, never appends it.
            emit({ type: 'data-flight-search', data: result.reply });
            emit({ type: 'message-metadata', messageMetadata: { sessionId: result.sessionId } });
            emit({ type: 'finish', finishReason: 'stop' }); complete = true;
          };
          const consume = async (response: Response) => {
            if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
              await response.body?.cancel(); throw new ReplayUnavailable('回放暂不可用');
            }
            const streamReader = response.body.getReader(); reader = streamReader;
            const abortRead = () => { void streamReader.cancel().catch(() => {}); };
            signal.addEventListener('abort', abortRead, { once: true });
            const decoder = new TextDecoder(); let buffer = '';
            const dispatch = (frame: string) => {
              if (++frames > 8192) throw new Error('流式响应过大');
              const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
              if (!data) return;
              let payload;
              try { payload = JSON.parse(data); } catch { throw new StreamInterrupted('无效的流式事件'); }
              if (!payload || typeof payload !== 'object') throw new StreamInterrupted('无效的流式事件');
              if (payload.code === 'STREAM_UNAVAILABLE') throw new ReplayUnavailable('回放暂不可用');
              let event = payload;
              if ('event' in payload) {
                if (payload.requestId !== input.id) return;
                sequenced = true;
                if (!Number.isSafeInteger(payload.id) || payload.id < 1 || payload.id > 2000) throw new StreamInterrupted('无效的事件序号');
                if (payload.id <= cursor) return;
                if (payload.id !== cursor + 1) throw new StreamInterrupted('事件缺失，正在回放');
                event = payload.event;
                if (!event || typeof event !== 'object') throw new StreamInterrupted('无效的流式事件');
              } else if (sequenced) return; // Do not mix late legacy frames into a sequenced request.
              if (event.type === 'start') {
                if (typeof event.sessionId === 'string') {
                  if (actualSession && actualSession !== event.sessionId) throw new Error('会话已切换，请重新加载');
                  actualSession = event.sessionId;
                }
                begin();
              } else if (event.type === 'text-delta' && typeof event.delta === 'string') text(event.delta);
              else if (event.type === 'progress' && ['searching', 'answering'].includes(event.stage)) {
                begin(); emit({ type: 'data-trip-progress', id: 'trip-progress', data: { stage: event.stage } });
                // Keep only actual phase notifications, not fabricated tool calls or progress percentages.
                if (event.stage === 'searching' && sawTool) pendingPlan = false;
                else if (!steps[steps.length - 1]?.id.startsWith(`${event.stage}-`)) {
                  steps = [...steps.map(step => ({ ...step, status: 'completed' as const })), {
                    id: `${event.stage}-${steps.length}`, label: event.stage === 'searching' ? '查询航班快照' : '整理回答', status: 'running',
                  }];
                  pendingPlan = event.stage === 'answering';
                  process();
                }
              } else if (event.type === 'tool' && typeof event.id === 'string' && /^[\w-]{1,64}$/.test(event.id)
                && typeof event.name === 'string' && typeof event.summary === 'string'
                && (event.status === 'running' || event.status === 'completed' || event.status === 'failed')) {
                begin(); applyTool(event);
              } else if (event.type === 'result') finish(event);
              else if (event.type === 'error') {
                steps = steps.map(step => step.status === 'running' ? { ...step, status: 'failed' } : step); process();
                throw new Error(typeof event.message === 'string' ? event.message : '回答未完成，请重新加载对话');
              }
              if ('event' in payload) cursor = payload.id;
            };
            try {
              while (!complete && !cancelled) {
                signal.throwIfAborted();
                let next;
                try { next = await streamReader.read(); } catch { throw new StreamInterrupted('流式连接中断'); }
                signal.throwIfAborted();
                if (next.done) throw new StreamInterrupted('流式连接提前结束');
                readBytes += next.value.byteLength;
                if (readBytes > 8 * 1024 * 1024) throw new Error('流式响应过大');
                buffer += decoder.decode(next.value, { stream: true });
                let match;
                while (!complete && (match = /\r?\n\r?\n/.exec(buffer))) {
                  const frame = buffer.slice(0, match.index).replace(/\r\n/g, '\n');
                  if (frame.length > MAX_EVENT) throw new Error('流式响应过大');
                  buffer = buffer.slice(match.index + match[0].length); dispatch(frame);
                }
                if (buffer.length > MAX_EVENT) throw new Error('流式响应过大');
              }
            } finally {
              signal.removeEventListener('abort', abortRead);
              await streamReader.cancel().catch(() => {}); streamReader.releaseLock();
            }
          };
          const recover = async (allowReplay: boolean) => {
            signal.throwIfAborted();
            if (cancelled) throw new Error('已停止等待');
            begin(); emit({ type: 'data-trip-progress', id: 'trip-progress', data: { stage: 'recovering' } });
            if (allowReplay && dependencies.replay !== false) {
              // Bounded GET-only reconnect, scoped to the request and its persisted actual session.
              const replay = dependencies.paths?.replay ?? '/api/routes/ai-trip/conversation/requests';
              for (let attempt = 0; attempt < 2 && !complete; attempt++) {
                const params = new URLSearchParams({ after: String(cursor) });
                if (actualSession) params.set('sessionId', actualSession);
                try {
                  const response = await dependencies.fetch(`${replay}/${encodeURIComponent(input.id)}/stream?${params}`, {
                    method: 'GET', credentials: 'same-origin', cache: 'no-store', signal, headers: { Accept: 'text/event-stream' },
                  }).catch(() => { throw new StreamInterrupted('回放连接中断'); });
                  await consume(response);
                } catch (error) {
                  signal.throwIfAborted();
                  if (error instanceof ReplayUnavailable) break;
                  if (!(error instanceof StreamInterrupted)) throw error;
                }
              }
              if (complete) return;
            }
            // History is a final-result fallback only; reject a new selected conversation before matching IDs.
            if (dependencies.get) {
              const page = await dependencies.get(signal);
              if (actualSession && page.sessionId && page.sessionId !== actualSession) throw new Error('会话已切换，请重新加载');
              const saved = page.turns.find(turn => turn.message.id === input.id && turn.message.text === input.text);
              if (saved && page.sessionId) { finish({ ...saved, sessionId: page.sessionId }); return; }
            }
            steps = steps.map(step => step.status === 'running' ? { ...step, status: 'failed' } : step); process();
            throw new Error('本次请求尚未确认完成，请稍后重新加载对话；不会自动重复发送。');
          };
          try {
            let response: Response | undefined;
            try {
              response = await dependencies.fetch(dependencies.paths?.stream ?? '/api/routes/ai-trip/conversation/stream', {
                method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
                headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(input),
              });
            } catch { await recover(true); }
            signal.throwIfAborted();
            if (response) {
              if ([404, 405, 501].includes(response.status)) {
                await response.body?.cancel(); finish(await dependencies.send(input, signal));
              } else {
                if (!response.ok) {
                  const result = await response.json().catch(() => ({}));
                  throw new SiteRequestError(response.status, typeof result.message === 'string' ? result.message : '请求失败');
                }
                try { await consume(response); }
                catch (error) {
                  signal.throwIfAborted();
                  if (!(error instanceof StreamInterrupted) || cancelled) throw error;
                  await recover(sequenced && !(error instanceof ReplayUnavailable));
                }
              }
            }
            if (!cancelled) controller.close();
          } catch (error) { if (!cancelled) controller.error(error); }
          finally { if (active === operation) active = undefined; }
        },
        async cancel() { cancelled = true; operation.abort(); await reader?.cancel().catch(() => {}); },
      });
    },
    async reconnectToStream() { return null; },
  };
}

export const tripChatTransport = createTripChatTransport({ fetch: (...args) => fetch(...args), send: sendTripMessage, get: getTripConversation });
export const guestTripChatTransport = createTripChatTransport({ fetch: (...args) => fetch(...args), send: sendGuestTripMessage,
  get: getGuestTripConversation, paths: { stream: '/api/routes/ai-trip/guest/conversation/stream',
    replay: '/api/routes/ai-trip/guest/conversation/requests' } });
