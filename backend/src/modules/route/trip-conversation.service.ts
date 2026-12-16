import { BadRequestException, ConflictException, GoneException, HttpException, Injectable, NotFoundException, OnModuleDestroy, Optional, ServiceUnavailableException } from '@nestjs/common';
import { Annotation, END, InMemoryStore, MemorySaver, START, StateGraph, type BaseCheckpointSaver, type BaseStore } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { PostgresStore } from '@langchain/langgraph-checkpoint-postgres/store';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TripStreamObserver } from './trip-stream';
import { TripStreamJournal, type TripStreamEnvelope } from './trip-stream-journal';
import { Pool } from 'pg';
import { z } from 'zod/v4';
import { tripSearchCriteria } from './ai-trip-intent';
import { TripAgentService } from './trip-agent.service';
import { TripPersonalMemory, type PersonalMemoryChanges } from './trip-personal-memory';
import { compactSummary, modelContext, type SummaryAnchor, type ContextMessage } from './trip-context-memory';
import type { RunnableConfig } from '@langchain/core/runnables';
import { TripAiBudget } from './trip-ai-budget';
import { TripConversationHistory, type ConversationMemory, type ConversationTurn } from './trip-conversation-history';

const messageSchema = z.object({ id: z.string().regex(/^[\w-]{1,64}$/), text: z.string().trim().min(1).max(500), sessionId: z.uuid().nullable().optional() }).strict();
type Message = Pick<z.infer<typeof messageSchema>, 'id' | 'text'>;
const sessionPatch = z.object({ title: z.string().trim().min(1).max(80).optional(), group: z.string().trim().max(40).optional(), archived: z.boolean().optional() })
  .strict().refine(value => Object.keys(value).length > 0);
const sessionFilters = z.object({ q: z.string().trim().max(80).optional(), group: z.string().trim().max(40).optional(),
  archived: z.union([z.boolean(), z.enum(['true', 'false']).transform(value => value === 'true')]).optional() }).strict();
const planSource = z.object({ messageId: z.string().regex(/^[\w-]{1,64}$/), city: z.string().trim().min(1).max(100) }).strict();
const planPatch = z.object({ revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), title: z.string().trim().min(1).max(80).optional(), notes: z.string().max(2000).optional() })
  .strict().refine(value => value.title !== undefined || value.notes !== undefined);
const offsetSchema = z.coerce.number().int().min(0).max(1_000_000);
type Turn = ConversationTurn;
const pageSchema = z.object({ sessionId: z.uuid().nullish(), before: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullish() }).strict();
const state = Annotation.Root({
  incoming: Annotation<Message | null>(),
  turns: Annotation<Turn[]>(),
  previous: Annotation<z.infer<typeof tripSearchCriteria> | undefined>(),
  unverifiedConstraints: Annotation<string[] | undefined>(),
  traceSession: Annotation<string>(),
  traceTurn: Annotation<number>(),
  historyCount: Annotation<number>(),
  summary: Annotation<string>(),
  summaryThrough: Annotation<SummaryAnchor | undefined>(),
  pendingMemory: Annotation<PersonalMemoryChanges | null>(),
  guest: Annotation<boolean>(),
});
const MAX_TURNS = 5;
const SCHEMA_LOCK = 'suixinfei-trip-conversation-schema-v1';

@Injectable()
export class TripConversationService implements OnModuleDestroy {
  private pool?: Pool;
  private readonly writing = new Set<string>();
  private readonly events = new AsyncLocalStorage<TripStreamObserver>();
  private readonly pending = new Map<string, { input: z.infer<typeof messageSchema>; promise: Promise<{ turn: Turn; sessionId: string }>; waiters: number }>();
  private store?: ReturnType<TripConversationService['initialize']>;

  constructor(private readonly agent: TripAgentService, @Optional() private readonly budget?: TripAiBudget) {}

  private createGraph(saver: BaseCheckpointSaver, store: BaseStore, archive: TripConversationHistory) {
    const personal = new TripPersonalMemory(store);
    return new StateGraph(state)
      .addNode('answer', async ({ incoming, turns = [], previous, unverifiedConstraints, traceSession, traceTurn, historyCount = 0, summary = '', summaryThrough, guest = false }, config: RunnableConfig) => {
        if (!incoming) throw new BadRequestException('请提供一条有效的对话消息');
        const text = (items: Turn[]): ContextMessage[] => items.flatMap(({ message, reply }) => [
          { role: 'user' as const, content: message.text }, { role: 'assistant' as const, content: reply.text },
        ]);
        const older = turns.slice(0, Math.max(0, turns.length - MAX_TURNS + 1));
        const recent = turns.slice(-MAX_TURNS + 1);
        const thread = config.configurable!.thread_id as string;
        if (older.length) {
          const sequence = await archive.sequenceForMessage(thread, traceSession, older.at(-1)!.message.id);
          if (!sequence) throw new ServiceUnavailableException('摘要源历史暂不可用，请稍后重试');
          summary = await compactSummary(summary, text(older), (prior, batch, signal) =>
            this.agent.summarize(prior, batch, { sessionId: traceSession, turn: traceTurn }, signal));
          summaryThrough = { sequence, messageId: older.at(-1)!.message.id };
        }
        const personalMemory = guest ? {} : await personal.read(thread);
        const emit = this.events.getStore();
        const request = { messages: modelContext([...text(recent), { role: 'user', content: incoming.text }], summary), previous,
          ...(Object.keys(personalMemory).length ? { personalMemory } : {}),
          ...(summary ? { summary } : {}), ...(unverifiedConstraints === undefined ? {} : { unverifiedConstraints }) };
        const trace = { sessionId: traceSession, turn: traceTurn };
        const allowMemory = !guest;
        const { memoryChanges, ...reply } = await (emit ? this.agent.chat(request, trace, undefined, allowMemory, emit)
          : this.agent.chat(request, trace, undefined, allowMemory));
        return { incoming: null, pendingMemory: guest ? null : memoryChanges ?? null, turns: [...recent, { message: incoming, reply }], summary, summaryThrough, historyCount: historyCount + 1,
          previous: reply.criteria ?? previous, unverifiedConstraints: reply.unverifiedConstraints ?? unverifiedConstraints };
      })
      .addEdge(START, 'answer')
      .addEdge('answer', END)
      .compile({ checkpointer: saver, store });
  }

  private async initialize() {
    const url = process.env.TRIP_CHAT_DATABASE_URL?.trim() || process.env.TRIP_AI_BUDGET_DATABASE_URL?.trim();
    if (!url && process.env.NODE_ENV === 'test') {
      const saver = new MemorySaver();
      const store = new InMemoryStore();
      const archive = new TripConversationHistory();
      return { saver, store, personal: new TripPersonalMemory(store), graph: this.createGraph(saver, store, archive), archive, journal: new TripStreamJournal() };
    }
    if (!url) throw new ServiceUnavailableException('会话存储尚未配置');
    if (!this.pool) {
      this.pool = new Pool({ connectionString: url, max: 8, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
      this.pool.on('error', () => { /* Requests can reconnect; never expose connection details. */ });
    }
    const saver = new PostgresSaver(this.pool, undefined, { schema: 'trip_chat' });
    const store = new PostgresStore({ connectionOptions: { connectionString: url, max: 3, connectionTimeoutMillis: 3000, statement_timeout: 5000 },
      schema: 'trip_chat', ensureTables: false });
    // The pinned SDK owns its pool but exposes no public idle-error hook.
    store['core'].pool.on('error', () => {});
    try {
      const archive = new TripConversationHistory(this.pool);
      const journal = new TripStreamJournal(this.pool);
      await this.withDbLock(SCHEMA_LOCK, async () => { await saver.setup(); await store.setup(); await archive.setup(); await journal.setup(); }, true);
      return { saver, store, personal: new TripPersonalMemory(store), graph: this.createGraph(saver, store, archive), archive, journal };
    } catch (error) {
      await store.stop();
      throw error;
    }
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

  private async withDbLock<T>(key: string, run: () => Promise<T>, wait = false, waitMs = 5000): Promise<T> {
    if (!this.pool) return run();
    const client = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query('BEGIN');
      if (wait) await client.query("SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $1, true)", [String(waitMs)]);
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

  private async write<T>(thread: string, run: () => Promise<T>, wait = false) {
    if (this.writing.has(thread)) throw new ConflictException('这个会话正在处理上一条消息，请稍后重试');
    // Reserve connections for checkpointer operations and restore requests.
    if (this.writing.size >= 3) throw new ServiceUnavailableException('行程助手正在忙，请稍后重试');
    this.writing.add(thread);
    try { return await this.safely(() => this.withDbLock(thread, run, wait, 65_000)); }
    finally { this.writing.delete(thread); }
  }

  private async finishMemory(context: Awaited<ReturnType<TripConversationService['initialize']>>, thread: string, snapshot: Partial<typeof state.State>) {
    if (snapshot.guest || !snapshot.pendingMemory) return;
    await context.personal.apply(thread, snapshot.pendingMemory);
    await context.graph.updateState({ configurable: { thread_id: thread } }, { pendingMemory: null }, 'answer');
    snapshot.pendingMemory = null;
  }

  private async summaryMatches(context: Awaited<ReturnType<TripConversationService['initialize']>>, thread: string, memory: Partial<typeof state.State>) {
    // Legacy summaries remain readable; only newly anchored summaries claim provenance.
    const anchor = memory.summaryThrough;
    if (!anchor) return true;
    if (!memory.traceSession || !memory.summary || !Number.isSafeInteger(anchor.sequence) || anchor.sequence <= 0
      || anchor.sequence > (memory.historyCount ?? 0) || !memory.turns?.length) return false;
    return context.archive.matchesSummaryAnchor(thread, memory.traceSession, anchor, memory.turns[0].message.id);
  }

  private async load(context: Awaited<ReturnType<TripConversationService['initialize']>>, thread: string) {
    const config = { configurable: { thread_id: thread }, durability: 'sync' as const };
    await context.archive.migrate(thread);
    const { values } = await context.graph.getState(config);
    const snapshot = values as Partial<typeof state.State>;
    await this.finishMemory(context, thread, snapshot);
    if (snapshot.turns?.length && await this.summaryMatches(context, thread, snapshot)) return snapshot;
    const session = await context.archive.current(thread);
    if (!session) return snapshot;
    const header = await context.archive.header(thread, session);
    if (!header) throw new ServiceUnavailableException('会话历史暂不可用');
    const page = await context.archive.page(thread, session, undefined, MAX_TURNS);
    const restored: ConversationMemory = { turns: page.turns, traceSession: session, traceTurn: header.traceTurn,
      historyCount: header.historyCount, summary: header.summary, summaryThrough: header.summaryThrough,
      previous: header.previous, unverifiedConstraints: header.unverifiedConstraints };
    if (!await this.summaryMatches(context, thread, restored)) throw new ServiceUnavailableException('摘要与历史不一致，请稍后重新加载；原始历史仍保留');
    await context.graph.updateState(config, restored, 'answer');
    return restored;
  }

  async read(accountId: string) { return { turns: (await this.page(accountId)).turns }; }

  async page(accountId: string, input: unknown = {}) {
    const parsed = pageSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException('无效的历史分页参数');
    const context = await this.getStore();
    const thread = this.config(accountId).configurable.thread_id;
    // A history read may repair checkpoints/archive rows. Concurrent instances
    // must serialize those repairs, not reject an otherwise read-only restore.
    return this.write(thread, async () => {
      const snapshot = await this.load(context, thread);
      await context.archive.save(thread, snapshot);
      const session = parsed.data.sessionId ?? (snapshot.turns?.length ? snapshot.traceSession : undefined);
      if (!session) return { sessionId: null, session: null, turns: [] as Turn[], hasMore: false, before: null };
      return context.archive.page(thread, session, parsed.data.before);
    }, true);
  }

  async sessions(accountId: string, offset: unknown = 0, filter: unknown = {}) {
    const parsed = offsetSchema.safeParse(offset);
    const selected = sessionFilters.safeParse(filter);
    if (!parsed.success || !selected.success) throw new BadRequestException('无效的历史分页参数');
    const context = await this.getStore();
    const thread = this.config(accountId).configurable.thread_id;
    return this.write(thread, async () => {
      await context.archive.save(thread, await this.load(context, thread));
      return context.archive.sessions(thread, parsed.data, selected.data);
    });
  }

  async regressionState(id: string) {
    const page = await this.page(id);
    return { sessionId: page.sessionId, turns: page.turns.map(turn => turn.message.id) };
  }

  private async withSession<T>(accountId: string, sessionId: unknown,
    run: (context: Awaited<ReturnType<TripConversationService['initialize']>>, thread: string, session: string) => Promise<T>) {
    const parsed = z.uuid().safeParse(sessionId);
    if (!parsed.success) throw new BadRequestException('无效的会话标识');
    const context = await this.getStore();
    const thread = this.config(accountId).configurable.thread_id;
    return this.write(thread, async () => {
      await context.archive.save(thread, await this.load(context, thread));
      if (!await context.archive.header(thread, parsed.data)) throw new NotFoundException('会话不存在');
      return run(context, thread, parsed.data);
    });
  }

  async resume(accountId: string, sessionId: unknown) {
    return this.withSession(accountId, sessionId, async (context, thread, session) => {
      const header = (await context.archive.header(thread, session))!;
      if (header.historyCount > 0 && header.first > header.historyCount) throw new GoneException('这段聊天记录已超过 90 天保留期限，请新建对话；不会重新生成旧回答。');
      if (header.archived) throw new ConflictException('请先恢复已归档的会话');
      const recent = await context.archive.page(thread, session, undefined, MAX_TURNS);
      const memory = { turns: recent.turns, traceSession: session, traceTurn: header.traceTurn, historyCount: header.historyCount,
        previous: header.previous, unverifiedConstraints: header.unverifiedConstraints, summary: header.summary ?? '', summaryThrough: header.summaryThrough, incoming: null };
      if (!await this.summaryMatches(context, thread, memory)) throw new ServiceUnavailableException('摘要与历史不一致，请重新加载');
      await context.saver.deleteThread(thread);
      await context.graph.updateState({ configurable: { thread_id: thread } }, memory, 'answer');
      await context.archive.save(thread, memory);
      return context.archive.page(thread, session);
    });
  }

  async updateSession(accountId: string, sessionId: unknown, input: unknown) {
    const parsed = sessionPatch.safeParse(input);
    if (!parsed.success) throw new BadRequestException('请提供有效的会话名称、分组或归档状态');
    return this.withSession(accountId, sessionId, (context, thread, session) => context.archive.updateSession(thread, session, parsed.data));
  }

  async plans(accountId: string, sessionId: unknown, offset: unknown = 0) {
    const parsed = offsetSchema.safeParse(offset);
    if (!parsed.success) throw new BadRequestException('无效的行程分页参数');
    return this.withSession(accountId, sessionId, (context, thread, session) => context.archive.plans(thread, session, parsed.data));
  }

  async savePlan(accountId: string, sessionId: unknown, input: unknown) {
    const parsed = planSource.safeParse(input);
    if (!parsed.success) throw new BadRequestException('请选择有效的会话消息与目的地');
    return this.withSession(accountId, sessionId, (context, thread, session) => context.archive.savePlan(thread, session, parsed.data.messageId, parsed.data.city));
  }

  async updatePlan(accountId: string, sessionId: unknown, planId: unknown, input: unknown) {
    const parsed = planPatch.safeParse(input);
    const id = z.string().regex(/^[a-f0-9]{64}$/).safeParse(planId);
    if (!parsed.success || !id.success) throw new BadRequestException('请提供有效的行程名称、备注和版本');
    return this.withSession(accountId, sessionId, (context, thread, session) => context.archive.updatePlan(thread, session, id.data, parsed.data));
  }

  async send(accountId: string, input: unknown, reserve: () => Promise<void>) {
    return (await this.sendMessage(accountId, input, reserve)).turn;
  }

  async sendMessage(accountId: string, input: unknown, reserve: () => Promise<void>, emit?: TripStreamObserver, envelope?: (event: TripStreamEnvelope) => void, guest = false) {
    const parsed = messageSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException('请提供一条有效的对话消息');
    const thread = this.config(accountId).configurable.thread_id;
    const running = this.pending.get(thread);
    if (running) {
      if (JSON.stringify(running.input) !== JSON.stringify(parsed.data)) throw new ConflictException('这个会话正在处理上一条消息，请稍后重试');
      if (running.waiters >= 8) throw new ServiceUnavailableException('行程助手正在忙，请稍后重试');
      running.waiters++;
      try {
        const result = await running.promise;
        emit?.({ type: 'start', sessionId: result.sessionId });
        if (envelope) await this.performMessage(accountId, parsed.data, reserve, undefined, envelope, guest);
        return result;
      } finally { running.waiters--; }
    }
    if (this.pending.size >= 3) throw new ServiceUnavailableException('行程助手正在忙，请稍后重试');
    const operation = () => this.performMessage(accountId, parsed.data, reserve, emit, envelope, guest);
    const promise = emit ? this.events.run(emit, operation) : operation();
    this.pending.set(thread, { input: parsed.data, promise, waiters: 0 });
    try { return await promise; } finally { this.pending.delete(thread); }
  }

  private async performMessage(accountId: string, input: z.infer<typeof messageSchema>, reserve: () => Promise<void>, emit?: TripStreamObserver, envelope?: (event: TripStreamEnvelope) => void, guest = false) {
    const context = await this.getStore();
    const config = this.config(accountId);
    const thread = config.configurable.thread_id;
    return this.write(thread, async () => {
      const snapshot = await this.load(context, thread);
      await context.archive.save(thread, snapshot);
      const current = snapshot.turns?.length ? snapshot.traceSession : null;
      const saved = snapshot.traceSession ? await context.archive.find(thread, snapshot.traceSession, input.id) : undefined;
      // The first response can be lost before the client learns the new session ID.
      if (input.sessionId !== undefined && input.sessionId !== current && !(input.sessionId === null && saved)) {
        throw new ConflictException('会话已在其他页面切换，请刷新后重试');
      }
      if (saved) {
        if (saved.message.text !== input.text) throw new ConflictException('消息标识已使用');
        emit?.({ type: 'start', sessionId: snapshot.traceSession! });
        if (envelope) {
          const key = { account: thread, session: snapshot.traceSession!, request: input.id };
          const owner = await context.journal.begin(key);
          if (owner) await context.journal.append(key, owner, { type: 'start', sessionId: key.session });
          const page = await context.journal.read(thread, input.id, key.session, 0);
          if (!page.terminal) await context.journal.append(key, owner ?? page.owner, { type: 'result', reply: saved.reply, sessionId: key.session });
          (await context.journal.read(thread, input.id, key.session, 0)).events.forEach(envelope);
        }
        return { turn: saved, sessionId: snapshot.traceSession! };
      }
      if (current && (await context.archive.header(thread, current))?.archived) throw new ConflictException('请先恢复已归档的会话');
      const incoming = { id: input.id, text: input.text };
      const sessionId = snapshot.traceSession ?? randomUUID();
      const key = { account: thread, session: sessionId, request: input.id };
      // Check any prior journal even on JSON: a failed/abandoned paid stream
      // must not become another model attempt merely by changing transport.
      let prior: Awaited<ReturnType<TripStreamJournal['read']>> | undefined;
      try { prior = await context.journal.read(thread, input.id, sessionId, 0); }
      catch (error) { if (!(error instanceof NotFoundException)) throw error; }
      if (prior) {
        if (envelope) { prior.events.forEach(envelope); return Promise.reject(new ConflictException('回复处理未完成，请查看会话历史；不要重复发送问题')); }
        throw new ConflictException('回复处理未完成，请查看会话历史；不要重复发送问题');
      }
      let owner: string | null = null;
      let queue = Promise.resolve();
      let pendingWrites = 0;
      let pendingBytes = 0;
      let failure: unknown;
      if (envelope) {
        // Persist the actual new session before exposing start, so reconnects
        // and crashes cannot allocate a different journal key for this turn.
        if (!snapshot.traceSession) await context.graph.updateState(config, { traceSession: sessionId, turns: [], traceTurn: 0, incoming: null }, 'answer');
        owner = await context.journal.begin(key);
        if (!owner) throw new ConflictException('回复已接受，请恢复已有回复');
        const start = await context.journal.append(key, owner, { type: 'start', sessionId });
        if (!start) throw new ServiceUnavailableException('STREAM_UNAVAILABLE');
        envelope(start);
      }
      const observe: TripStreamObserver = event => {
        if (!owner) { emit?.(event); return; }
        if (event.type === 'start' || failure) return;
        const bytes = Buffer.byteLength(JSON.stringify(event));
        if (pendingWrites >= 64 || pendingBytes + bytes > 256 * 1024) { failure = new ServiceUnavailableException('STREAM_UNAVAILABLE'); return; }
        pendingWrites++; pendingBytes += bytes;
        queue = queue.then(async () => {
          if (failure) return;
          const frame = await context.journal.append(key, owner!, event);
          if (!frame) throw new ServiceUnavailableException('STREAM_UNAVAILABLE');
          envelope?.(frame);
        }).catch(error => { failure = error; }).finally(() => { pendingWrites--; pendingBytes -= bytes; });
      };
      const run = async () => {
        emit?.({ type: 'start', sessionId });
        const result = await context.graph.invoke({ incoming, traceSession: sessionId, guest,
          historyCount: snapshot.historyCount ?? snapshot.traceTurn ?? snapshot.turns?.length ?? 0,
          traceTurn: (snapshot.traceTurn ?? snapshot.turns?.length ?? 0) + 1 }, config);
        await this.finishMemory(context, thread, result);
        // Checkpoint first: a failed archive write is repaired on retry without another model call.
        await context.archive.save(thread, result);
        return { turn: result.turns[result.turns.length - 1], sessionId: result.traceSession };
      };
      // Message IDs are unique within a conversation, not necessarily across new conversations.
      try {
        await reserve();
        const execute = () => this.budget ? this.budget.withQuestion(JSON.stringify([thread, sessionId]), input.id, accountId, run) : run();
        const result = await (owner ? this.events.run(observe, execute) : execute());
        await queue;
        if (failure) throw failure;
        if (owner) {
          const frame = await context.journal.append(key, owner, { type: 'result', reply: result.turn.reply, sessionId: result.sessionId });
          if (!frame) throw new ServiceUnavailableException('STREAM_UNAVAILABLE');
          envelope?.(frame);
        }
        return result;
      } catch (error) {
        await queue;
        if (owner) {
          const response = error instanceof HttpException ? error.getResponse() : undefined;
          const safeHttpMessage = typeof response === 'string' ? response
            : response && typeof response === 'object' && 'message' in response && typeof response.message === 'string'
              ? response.message : error instanceof HttpException ? error.message : undefined;
          const message = failure ? '回复恢复暂不可用，请查看会话历史；不要重复发送问题'
            : safeHttpMessage || '行程助手暂时无法回答，请查看会话历史；不要重复发送问题';
          const frame = await context.journal.append(key, owner, { type: 'error', message });
          if (frame) envelope?.(frame);
        }
        throw error;
      }
    }, true);
  }

  async streamPage(accountId: string, requestId: string, sessionId: string | undefined, after: number) {
    if (!/^[\w-]{1,64}$/.test(requestId) || (sessionId !== undefined && !z.uuid().safeParse(sessionId).success) || !Number.isSafeInteger(after) || after < 0 || after > 2000) {
      throw new BadRequestException('无效的回复恢复参数');
    }
    const context = await this.getStore();
    return context.journal.read(this.config(accountId).configurable.thread_id, requestId, sessionId, after);
  }

  async reset(accountId: string, purgeRegression = false) {
    if (purgeRegression && !/^trip-regression:\d+:\d+$/.test(accountId)) throw new BadRequestException('无效的回归会话');
    const context = await this.getStore();
    const thread = this.config(accountId).configurable.thread_id;
    await this.write(thread, async () => {
      const snapshot = await this.load(context, thread);
      await context.archive.save(thread, snapshot);
      await context.saver.deleteThread(thread);
      await context.archive.detach(thread);
      if (purgeRegression) {
        await context.personal.clear(thread);
        let sessions = (await context.archive.sessions(thread, 0)).sessions;
        while (sessions.length) {
          for (const session of sessions) await context.archive.purge(thread, session.id);
          sessions = (await context.archive.sessions(thread, 0)).sessions;
        }
        await context.archive.purgeLegacy(thread);
      }
    });
  }

  async onModuleDestroy() {
    const context = await this.store?.catch(() => undefined);
    try { if (context?.store instanceof PostgresStore) await context.store.stop(); }
    finally { await this.pool?.end(); }
  }
}
