import { BadRequestException, ConflictException, HttpException, Injectable, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { Annotation, END, MemorySaver, START, StateGraph, type BaseCheckpointSaver } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { z } from 'zod/v4';
import { tripSearchCriteria } from './ai-trip-intent';
import { TripAgentService } from './trip-agent.service';

const messageSchema = z.object({ id: z.string().regex(/^[\w-]{1,64}$/), text: z.string().trim().min(1).max(500) }).strict();
type Message = z.infer<typeof messageSchema>;
type Reply = Awaited<ReturnType<TripAgentService['chat']>>;
type Turn = { message: Message; reply: Reply };
const state = Annotation.Root({
  incoming: Annotation<Message | null>(),
  turns: Annotation<Turn[]>(),
  previous: Annotation<z.infer<typeof tripSearchCriteria> | undefined>(),
  unverifiedConstraints: Annotation<string[] | undefined>(),
  traceSession: Annotation<string>(),
  traceTurn: Annotation<number>(),
});
const MAX_TURNS = 20;
const SCHEMA_LOCK = 'suixinfei-trip-conversation-schema-v1';

@Injectable()
export class TripConversationService implements OnModuleDestroy {
  private pool?: Pool;
  private readonly writing = new Set<string>();
  private store?: ReturnType<TripConversationService['initialize']>;

  constructor(private readonly agent: TripAgentService) {}

  private createGraph(saver: BaseCheckpointSaver) {
    return new StateGraph(state)
      .addNode('answer', async ({ incoming, turns = [], previous, unverifiedConstraints, traceSession, traceTurn }) => {
        if (!incoming) throw new BadRequestException('请提供一条有效的对话消息');
        const messages = turns.slice(-5).flatMap(({ message, reply }) => [
          { role: 'user', content: message.text }, { role: 'assistant', content: reply.text },
        ]);
        const reply = await this.agent.chat({ messages: [...messages, { role: 'user', content: incoming.text }], previous,
          ...(unverifiedConstraints === undefined ? {} : { unverifiedConstraints }) }, { sessionId: traceSession, turn: traceTurn });
        return { incoming: null, turns: [...turns, { message: incoming, reply }].slice(-MAX_TURNS),
          previous: reply.criteria ?? previous, unverifiedConstraints: reply.unverifiedConstraints ?? unverifiedConstraints };
      })
      .addEdge(START, 'answer')
      .addEdge('answer', END)
      .compile({ checkpointer: saver });
  }

  private async initialize() {
    const url = process.env.TRIP_CHAT_DATABASE_URL?.trim() || process.env.TRIP_AI_BUDGET_DATABASE_URL?.trim();
    if (!url && process.env.NODE_ENV === 'test') {
      const saver = new MemorySaver();
      return { saver, graph: this.createGraph(saver) };
    }
    if (!url) throw new ServiceUnavailableException('会话存储尚未配置');
    if (!this.pool) {
      this.pool = new Pool({ connectionString: url, max: 8, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
      this.pool.on('error', () => { /* Requests can reconnect; never expose connection details. */ });
    }
    const saver = new PostgresSaver(this.pool, undefined, { schema: 'trip_chat' });
    // Serialize checkpointer migrations independently of any one account.
    await this.withDbLock(SCHEMA_LOCK, () => saver.setup(), true);
    return { saver, graph: this.createGraph(saver) };
  }

  private async getStore() {
    this.store ??= this.initialize().catch(error => {
      this.store = undefined;
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('会话存储暂不可用，请稍后重试');
    });
    return this.store;
  }

  private config(accountId: string) {
    const key = createHash('sha256').update(`suixinfei-trip-conversation-v1:${accountId}`).digest('hex');
    return { configurable: { thread_id: key }, durability: 'sync' as const };
  }

  private async withDbLock<T>(key: string, run: () => Promise<T>, wait = false): Promise<T> {
    if (!this.pool) return run();
    const client = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await client.query<{ locked: boolean }>(wait
        ? 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))'
        : 'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked', [key]);
      if (!wait && !result.rows[0].locked) throw new ConflictException('这个会话正在处理上一条消息，请稍后重试');
      return await run();
    } finally {
      try { await client.query('ROLLBACK'); } catch { releaseError = new Error('Conversation lock connection lost'); }
      client.release(releaseError);
    }
  }

  private async safely<T>(run: () => Promise<T>) {
    try { return await run(); } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('会话存储暂不可用，请稍后重试');
    }
  }

  private async write<T>(thread: string, run: () => Promise<T>) {
    if (this.writing.has(thread)) throw new ConflictException('这个会话正在处理上一条消息，请稍后重试');
    // Reserve connections for checkpointer operations and restore requests.
    if (this.writing.size >= 3) throw new ServiceUnavailableException('行程助手正在忙，请稍后重试');
    this.writing.add(thread);
    try { return await this.safely(() => this.withDbLock(thread, run)); }
    finally { this.writing.delete(thread); }
  }

  async read(accountId: string) {
    const { graph } = await this.getStore();
    const { values } = await this.safely(() => graph.getState(this.config(accountId)));
    return { turns: (values as Partial<typeof state.State>).turns ?? [] };
  }

  async regressionState(id: string) {
    const { graph } = await this.getStore();
    const { values } = await this.safely(() => graph.getState(this.config(id)));
    const snapshot = values as Partial<typeof state.State>;
    return { sessionId: snapshot.traceSession ?? null, turns: snapshot.turns?.map(turn => turn.message.id) ?? [] };
  }

  async send(accountId: string, input: unknown, reserve: () => Promise<void>) {
    const parsed = messageSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException('请提供一条有效的对话消息');
    const { graph } = await this.getStore();
    const config = this.config(accountId);
    return this.write(config.configurable.thread_id, async () => {
      const { values } = await graph.getState(config);
      const snapshot = values as Partial<typeof state.State>;
      const saved = snapshot.turns?.find(turn => turn.message.id === parsed.data.id);
      if (saved) {
        if (saved.message.text !== parsed.data.text) throw new ConflictException('消息标识已使用');
        return saved;
      }
      await reserve();
      // A failed node never adds the user prompt or partial reply to the transcript.
      const result = await graph.invoke({ incoming: parsed.data, traceSession: snapshot.traceSession ?? randomUUID(),
        traceTurn: (snapshot.traceTurn ?? snapshot.turns?.length ?? 0) + 1 }, config);
      return result.turns[result.turns.length - 1];
    });
  }

  async reset(accountId: string) {
    const { saver } = await this.getStore();
    const thread = this.config(accountId).configurable.thread_id;
    await this.write(thread, () => saver.deleteThread(thread));
  }

  async onModuleDestroy() { await this.pool?.end(); }
}
