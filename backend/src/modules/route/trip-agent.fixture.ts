import type { AgentExecState, AgentReply } from './trip-agent.service';

type ChatDouble = (...args: any[]) => Promise<any>;
type SummarizeDouble = (...args: any[]) => Promise<any>;

/**
 * Adapts the legacy single-shot `chat(request, trace, timings, allowMemory, emit)`
 * test double to the step interface the conversation graph drives. Each model step
 * calls `chat` once and returns its reply as the final turn output.
 */
export function stepAgent(chat: ChatDouble, summarize: SummarizeDouble = async () => '合成摘要') {
  let context: { trace?: unknown; allowMemory?: boolean; emit?: (...args: any[]) => void } = {};
  return {
    summarize,
    traceTurn: async <T>(_trace: unknown, run: () => Promise<T>) => run(),
    prepareTurn: async (request: any, stepContext: { trace?: unknown; allowMemory?: boolean; emit?: (...args: any[]) => void }): Promise<AgentExecState> => {
      context = stepContext;
      return {
        request,
        conversation: [],
        promptReference: undefined,
        today: '2026-12-22',
        latestUserText: request.messages.at(-1)?.content ?? '',
        round: 0,
        pendingTools: [],
        searchCache: [],
        lastRoundSearchSignatures: [],
        weatherFailures: [],
        toolSequence: 0,
        modelMs: 0,
        summary: request.summary ?? '',
      };
    },
    modelStep: async (exec: AgentExecState): Promise<AgentExecState> => {
      const reply = context.emit
        ? await chat(exec.request, context.trace, undefined, context.allowMemory, context.emit)
        : await chat(exec.request, context.trace, undefined, context.allowMemory);
      return { ...exec, round: exec.round + 1, pendingTools: [], final: { reply } };
    },
    toolStep: async (exec: AgentExecState): Promise<AgentExecState> => exec,
    finalizeTurn: async (exec: AgentExecState): Promise<AgentReply> => exec.final!.reply,
  };
}
