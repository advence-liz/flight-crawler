import { ServiceUnavailableException } from '@nestjs/common';

export type ContextMessage = { role: 'user' | 'assistant'; content: string };
export type SummaryAnchor = { sequence: number; messageId: string };
export const CONTEXT_CHAR_BUDGET = 10_000;
export const MESSAGE_CHAR_BUDGET = 1500;
export const SUMMARY_INPUT_CHAR_BUDGET = 12_000;
const MAX_SUMMARY_BATCHES = 8;
const MAX_SUMMARY_SOURCE_CHARS = 60_000;
const excerptMarker = '\n[上下文摘录：完整内容保留在历史中]\n';

// Character limits are conservative input bounds, not a tokenizer estimate.
export function contextExcerpt(text: string, limit = MESSAGE_CHAR_BUDGET) {
  if (text.length <= limit) return text;
  const head = Math.floor((limit - excerptMarker.length) / 2);
  const tail = limit - excerptMarker.length - head;
  return text.slice(0, head) + excerptMarker + text.slice(-tail);
}

export function modelContext(messages: ContextMessage[], summary: string): ContextMessage[] {
  const bounded = messages.map(message => ({ ...message, content: message.role === 'assistant' ? contextExcerpt(message.content) : message.content }));
  if (summary.length + bounded.reduce((size, message) => size + message.content.length, 0) > CONTEXT_CHAR_BUDGET) {
    throw new ServiceUnavailableException('对话上下文过长，请新建对话；完整历史仍保留');
  }
  return bounded;
}

export async function compactSummary(summary: string, messages: ContextMessage[],
  summarize: (previous: string, batch: ContextMessage[], signal: AbortSignal) => Promise<string>) {
  if (messages.reduce((size, message) => size + message.content.length, 0) > MAX_SUMMARY_SOURCE_CHARS) {
    throw new ServiceUnavailableException('旧对话过长，请新建对话；完整历史仍保留');
  }
  const pieces = messages.flatMap(message => {
    const chunks: ContextMessage[] = [];
    for (let offset = 0; offset < message.content.length; offset += MESSAGE_CHAR_BUDGET) {
      chunks.push({ role: message.role, content: message.content.slice(offset, offset + MESSAGE_CHAR_BUDGET) });
    }
    return chunks;
  });
  const signal = AbortSignal.timeout(12_000);
  let index = 0;
  for (let attempt = 0; index < pieces.length; attempt++) {
    if (attempt >= MAX_SUMMARY_BATCHES || signal.aborted) throw new ServiceUnavailableException('上下文压缩未完成，完整历史仍保留');
    const batch: ContextMessage[] = [];
    while (index < pieces.length && JSON.stringify({ previousSummary: summary, messages: [...batch, pieces[index]] }).length <= SUMMARY_INPUT_CHAR_BUDGET) {
      batch.push(pieces[index++]);
    }
    if (!batch.length) throw new ServiceUnavailableException('摘要输入过长，完整历史仍保留');
    summary = await summarize(summary, batch, signal);
    if (signal.aborted) throw new ServiceUnavailableException('上下文压缩超时，完整历史仍保留');
  }
  return summary;
}
