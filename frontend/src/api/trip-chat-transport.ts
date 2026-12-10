import type { ChatTransport, UIMessage, UIMessageChunk } from 'ai';
import { sendTripMessage, type TripConversationTurn } from './site-auth';
import type { TripAgentReply } from './ai-trip';

export type TripChatUiMessage = UIMessage<{ sessionId: string | null }, { 'flight-search': Omit<TripAgentReply, 'text'> }>;

export function tripMessageText(message: TripChatUiMessage) {
  return message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
}

export function restoreTripMessages(turns: TripConversationTurn[]): TripChatUiMessage[] {
  return turns.flatMap(({ message, reply }): TripChatUiMessage[] => {
    const parts: TripChatUiMessage['parts'] = [{ type: 'text', text: reply.text }];
    if (reply.results || reply.criteria || reply.unverifiedConstraints !== undefined) parts.push({ type: 'data-flight-search', data: { results: reply.results, criteria: reply.criteria, unverifiedConstraints: reply.unverifiedConstraints } });
    return [
      { id: message.id, role: 'user', parts: [{ type: 'text', text: message.text }] },
      { id: `reply-${message.id}`, role: 'assistant', parts },
    ];
  });
}

export const tripChatTransport: ChatTransport<TripChatUiMessage> = {
  async sendMessages({ messages, abortSignal }) {
    const message = messages[messages.length - 1];
    if (message?.role !== 'user') throw new Error('Missing user message');
    const { reply, sessionId } = await sendTripMessage({ id: message.id, text: tripMessageText(message), sessionId: message.metadata?.sessionId ?? null }, abortSignal);
    // Bridge the existing JSON API into AI SDK UI chunks without changing model billing to streaming.
    return new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: 'start', messageId: `reply-${message.id}`, messageMetadata: { sessionId } });
        controller.enqueue({ type: 'text-start', id: 'trip-answer' });
        controller.enqueue({ type: 'text-delta', id: 'trip-answer', delta: reply.text });
        controller.enqueue({ type: 'text-end', id: 'trip-answer' });
        if (reply.results || reply.criteria || reply.unverifiedConstraints !== undefined) {
          controller.enqueue({ type: 'data-flight-search', data: { results: reply.results, criteria: reply.criteria, unverifiedConstraints: reply.unverifiedConstraints } });
        }
        controller.enqueue({ type: 'finish', finishReason: 'stop' });
        controller.close();
      },
    });
  },
  async reconnectToStream() { return null; },
};
