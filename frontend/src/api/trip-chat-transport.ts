import type { ChatTransport, UIMessage, UIMessageChunk } from 'ai';
import { getTripConversation, sendTripMessage, SiteRequestError, type TripConversationTurn } from './site-auth';
import type { TripAgentReply } from './ai-trip';

export type TripChatUiMessage = UIMessage<{ sessionId: string | null }, {
  'flight-search': TripAgentReply;
  'trip-progress': { stage: 'searching' | 'answering' | 'recovering' };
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
type Dependencies = {
  fetch: typeof fetch;
  send: typeof sendTripMessage;
  get?: typeof getTripConversation;
};
class StreamInterrupted extends Error {}
const MAX_EVENT = 2 * 1024 * 1024;

// POST keeps the existing same-origin session/CSRF boundary; never use a cross-origin EventSource.
export function createTripChatTransport(dependencies: Dependencies): ChatTransport<TripChatUiMessage> {
  return {
    async sendMessages({ messages, abortSignal }) {
      const message = messages[messages.length - 1];
      if (message?.role !== 'user') throw new Error('Missing user message');
      const input = { id: message.id, text: tripMessageText(message), sessionId: message.metadata?.sessionId ?? null };
      const signal = abortSignal ? AbortSignal.any([abortSignal, AbortSignal.timeout(65_000)]) : AbortSignal.timeout(65_000);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let cancelled = false;
      return new ReadableStream<UIMessageChunk>({
        async start(controller) {
          let started = false;
          let textStarted = false;
          let receivedText = false;
          let complete = false;
          let emitted = 0;
          let emittedBytes = 0;
          const emit = (chunk: UIMessageChunk) => {
            if (cancelled) return;
            emittedBytes += JSON.stringify(chunk).length;
            if (++emitted > 8192 || emittedBytes > 8 * 1024 * 1024) throw new Error('流式响应过大，请重新加载对话');
            controller.enqueue(chunk);
          };
          const begin = () => {
            if (!started) { emit({ type: 'start', messageId: `reply-${message.id}`, messageMetadata: { sessionId: input.sessionId } }); started = true; }
          };
          const text = (delta: string) => {
            begin();
            if (!textStarted) { emit({ type: 'text-start', id: 'trip-answer' }); textStarted = true; }
            emit({ type: 'text-delta', id: 'trip-answer', delta }); receivedText = true;
          };
          const finish = (result: Pick<Result, 'reply' | 'sessionId'>) => {
            if (!result.reply || typeof result.reply.text !== 'string' || typeof result.sessionId !== 'string') throw new StreamInterrupted('无效的完成结果');
            begin();
            if (!receivedText) text(result.reply.text);
            if (textStarted) emit({ type: 'text-end', id: 'trip-answer' });
            // This authoritative persisted reply replaces any partial text rather than appending it.
            emit({ type: 'data-flight-search', data: result.reply });
            emit({ type: 'message-metadata', messageMetadata: { sessionId: result.sessionId } });
            emit({ type: 'finish', finishReason: 'stop' }); complete = true;
          };
          const recover = async () => {
            if (abortSignal?.aborted || cancelled) throw abortSignal?.reason ?? new Error('已停止等待');
            begin(); emit({ type: 'data-trip-progress', id: 'trip-progress', data: { stage: 'recovering' } });
            // Only recover a completed checkpoint. An unknown/failed attempt must never auto-spend again.
            if (dependencies.get) {
              const page = await dependencies.get(signal);
              const saved = page.turns.find(turn => turn.message.id === input.id && turn.message.text === input.text);
              if (saved && page.sessionId) { finish({ ...saved, sessionId: page.sessionId }); return; }
              if (page.sessionId !== input.sessionId && page.sessionId !== null && input.sessionId !== null) throw new Error('会话已切换，请重新加载');
            }
            throw new Error('本次请求尚未确认完成，请稍后重新加载对话；不会自动重复发送。');
          };
          try {
            let response: Response;
            try {
              response = await dependencies.fetch('/api/routes/ai-trip/conversation/stream', {
                method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
                headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(input),
              });
            } catch (error) {
              if (signal.aborted || cancelled) throw error;
              await recover(); if (!cancelled) controller.close(); return;
            }
            if ([404, 405, 501].includes(response.status)) {
              await response.body?.cancel(); finish(await dependencies.send(input, signal));
            } else {
              if (!response.ok) {
                const result = await response.json().catch(() => ({}));
                throw new SiteRequestError(response.status, typeof result.message === 'string' ? result.message : '请求失败');
              }
              if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
                await response.body?.cancel(); await recover();
              } else {
                reader = response.body.getReader();
                const decoder = new TextDecoder();
                let buffer = '';
                const dispatch = (frame: string) => {
                  const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
                  if (!data) return;
                  let event;
                  try { event = JSON.parse(data); } catch { throw new StreamInterrupted('无效的流式事件'); }
                  if (event.type === 'start') begin();
                  else if (event.type === 'text-delta' && typeof event.delta === 'string') text(event.delta);
                  else if (event.type === 'progress' && ['searching', 'answering'].includes(event.stage)) {
                    begin(); emit({ type: 'data-trip-progress', id: 'trip-progress', data: { stage: event.stage } });
                  } else if (event.type === 'result') finish(event);
                  else if (event.type === 'error') throw new Error(typeof event.message === 'string' ? event.message : '回答未完成，请重新加载对话');
                };
                try {
                  while (!complete && !cancelled) {
                    let next;
                    try { next = await reader.read(); } catch { throw new StreamInterrupted('流式连接中断'); }
                    if (next.done) throw new StreamInterrupted('流式连接提前结束');
                    buffer += decoder.decode(next.value, { stream: true });
                    // Normalize CRLF only after a complete frame is available, including split CR/LF packets.
                    let match;
                    while (!complete && (match = /\r?\n\r?\n/.exec(buffer))) {
                      const frame = buffer.slice(0, match.index).replace(/\r\n/g, '\n');
                      if (frame.length > MAX_EVENT) throw new Error('流式响应过大');
                      buffer = buffer.slice(match.index + match[0].length); dispatch(frame);
                    }
                    if (buffer.length > MAX_EVENT) throw new Error('流式响应过大');
                  }
                } catch (error) {
                  await reader.cancel().catch(() => {});
                  if (!(error instanceof StreamInterrupted) || signal.aborted || cancelled) throw error;
                  await recover();
                } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
              }
            }
            if (!cancelled) controller.close();
          } catch (error) { if (!cancelled) controller.error(error); }
        },
        async cancel() { cancelled = true; await reader?.cancel().catch(() => {}); },
      });
    },
    async reconnectToStream() { return null; },
  };
}

export const tripChatTransport = createTripChatTransport({ fetch: (...args) => fetch(...args), send: sendTripMessage, get: getTripConversation });
