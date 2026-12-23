import { BadGatewayException, BadRequestException, ConflictException, GoneException, HttpException, Injectable, NotFoundException, OnModuleDestroy, Optional, ServiceUnavailableException } from '@nestjs/common';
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
import { MAX_TOOL_ROUNDS, STEP_DEADLINE_MS, TripAgentService, type AgentExecState } from './trip-agent.service';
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
  // In-flight turn state: one checkpoint per model step and per tool call.
  exec: Annotation<AgentExecState | null>(),
});
const MAX_TURNS = 5;
// prepare + finalize + per round: one model step and up to ten sequential tool steps.
const GRAPH_RECURSION_LIMIT = 2 + MAX_TOOL_ROUNDS * 11;
const SCHEMA_LOCK = 'suixinfei-trip-conversation-schema-v1';
// Bounded global write fan-out: each write holds one DB connection for its graph run.
const MAX_CONCURRENT_WRITES = 6;
// A single account may run several sessions at once, but never unboundedly.
const MAX_ACCOUNT_RUNS = 3;

@Injectable()
export class TripConversationService implements OnModuleDestroy {
  private pool?: Pool;
  private readonly writing = new Set<string>();
  private readonly events = new AsyncLocalStorage<TripStreamObserver>();
  private readonly pending = new Map<string, { input: z.infer<typeof messageSchema>; promise: Promise<{ turn: Turn; sessionId: string }>; waiters: number }>();
  private readonly accountRuns = new Map<string, number>();
  private store?: ReturnType<TripConversationService['initialize']>;

  constructor(private readonly agent: TripAgentService, @Optional() private readonly budget?: TripAiBudget) {}

  private createGraph(saver: BaseCheckpointSaver, store: BaseStore, archive: TripConversationHistory) {
    const personal = new TripPersonalMemory(store);
    const agent = this.agent;
    const text = (items: Turn[]): ContextMessage[] => items.flatMap(({ message, reply }) => [
      { role: 'user' as const, content: message.text }, { role: 'assistant' as const, content: reply.text },
    ]);
    const traceOf = (sessionId: string, turn: number) => ({ sessionId, turn });
    const deadlineOf = (config: RunnableConfig) => {
      const at = (config?.configurable as { deadlineAt?: number } | undefined)?.deadlineAt;
      return AbortSignal.timeout(at === undefined ? STEP_DEADLINE_MS : Math.max(1, at - Date.now()));
    };
    const route = (exec: AgentExecState | null | undefined) => {
      if (exec?.final) return 'finalize' as const;
      if (exec?.pendingTools?.length) return 'tool' as const;
      return 'model' as const;
    };
    const contextOf = (snapshot: Partial<typeof state.State>, config: RunnableConfig) => {
      const emit = this.events.getStore();
      return { trace: traceOf(snapshot.traceSession!, snapshot.traceTurn!), allowMemory: !snapshot.guest, emit, deadline: deadlineOf(config) };
    };
    return new StateGraph(state)
      .addNode('prepare', async (snapshot, config: RunnableConfig) => {
        const { incoming, turns = [], previous, unverifiedConstraints, traceSession, traceTurn, guest = false } = snapshot;
        if (!incoming) throw new BadRequestException('请提供一条有效的对话消息');
        let summary = snapshot.summary ?? '';
        let summaryThrough = snapshot.summaryThrough;
        const older = turns.slice(0, Math.max(0, turns.length - MAX_TURNS + 1));
        const recent = turns.slice(-MAX_TURNS + 1);
        // The graph runs on a session-scoped thread; history/personal memory stay account-scoped.
        const historyThread = (config.configurable as { history_thread_id?: string }).history_thread_id ?? (config.configurable!.thread_id as string);
        if (older.length) {
          const sequence = await archive.sequenceForMessage(historyThread, traceSession, older.at(-1)!.message.id);
          if (!sequence) throw new ServiceUnavailableException('摘要源历史暂不可用，请稍后重试');
          summary = await compactSummary(summary, text(older), (prior, batch, signal) =>
            agent.summarize(prior, batch, { sessionId: traceSession, turn: traceTurn }, signal));
          summaryThrough = { sequence, messageId: older.at(-1)!.message.id };
        }
        const personalMemory = guest ? {} : await personal.read(historyThread);
        const request = { messages: modelContext([...text(recent), { role: 'user', content: incoming.text }], summary), previous,
          ...(Object.keys(personalMemory).length ? { personalMemory } : {}),
          ...(summary ? { summary } : {}), ...(unverifiedConstraints === undefined ? {} : { unverifiedConstraints }) };
        const exec = await agent.prepareTurn(request, contextOf(snapshot, config));
        return { exec: { ...exec, summary, summaryThrough } };
      })
      .addNode('model', async (snapshot, config: RunnableConfig) => {
        const exec = snapshot.exec;
        if (!exec) throw new ServiceUnavailableException('会话状态暂不可用，请稍后重试');
        const next = await agent.modelStep(exec, contextOf(snapshot, config));
        return { exec: next };
      })
      .addNode('tool', async (snapshot, config: RunnableConfig) => {
        const exec = snapshot.exec;
        if (!exec?.pendingTools?.length) throw new ServiceUnavailableException('会话状态暂不可用，请稍后重试');
        const next = await agent.toolStep(exec, contextOf(snapshot, config));
        return { exec: next };
      })
      .addNode('finalize', async (snapshot, config: RunnableConfig) => {
        const { incoming, turns = [], previous, unverifiedConstraints, summary = '', summaryThrough, historyCount = 0, guest = false } = snapshot;
        const exec = snapshot.exec;
        if (!exec?.final) throw new ServiceUnavailableException('会话状态暂不可用，请稍后重试');
        const reply = await agent.finalizeTurn(exec, contextOf(snapshot, config));
        const { memoryChanges, ...clean } = reply;
        const recent = turns.slice(-MAX_TURNS + 1);
        return {
          incoming: null,
          pendingMemory: guest ? null : memoryChanges ?? null,
          turns: [...recent, { message: incoming!, reply: clean }],
          summary: exec.summary ?? summary,
          summaryThrough: exec.summaryThrough ?? summaryThrough,
          historyCount: historyCount + 1,
          previous: clean.criteria ?? previous,
          unverifiedConstraints: clean.unverifiedConstraints ?? unverifiedConstraints,
          exec: null,
        };
      })
      .addEdge(START, 'prepare')
      .addEdge('prepare', 'model')
      .addConditionalEdges('model', snapshot => route(snapshot.exec), { tool: 'tool', finalize: 'finalize' })
      .addConditionalEdges('tool', snapshot => route(snapshot.exec), { tool: 'tool', model: 'model', finalize: 'finalize' })
      .addEdge('finalize', END)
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

  // Business history, personal memory, the journal and the active pointer stay keyed
  // by an account-derived key (unchanged across the session-level migration). The
  // LangGraph checkpoint thread is derived per session so distinct sessions can run
  // in parallel.
  private historyThread(accountId: string) {
    return createHash('sha256').update(`suixinfei-trip-conversation-v1:${accountId}`).digest('hex');
  }

  // Derived from the account key (not the raw account id) so maintenance jobs that
  // only hold the account key can reconstruct a session's checkpoint thread.
  private sessionThread(accountKey: string, sessionId: string) {
    return createHash('sha256').update(`suixinfei-trip-conversation-session-v1:${accountKey}:${sessionId}`).digest('hex');
  }

  private config(accountId: string) {
    const thread = this.historyThread(accountId);
    return { configurable: { thread_id: thread, history_thread_id: thread }, durability: 'sync' as const };
  }

  private sessionConfig(accountId: string, sessionId: string) {
    const accountKey = this.historyThread(accountId);
    return { configurable: { thread_id: this.sessionThread(accountKey, sessionId), history_thread_id: accountKey }, durability: 'sync' as const };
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
    if (this.writing.size >= MAX_CONCURRENT_WRITES) throw new ServiceUnavailableException('行程助手正在忙，请稍后重试');
    this.writing.add(thread);
    try { return await this.safely(() => this.withDbLock(thread, run, wait, 65_000)); }
    finally { this.writing.delete(thread); }
  }

  private async withAccountRun<T>(accountKey: string, run: () => Promise<T>): Promise<T> {
    const current = this.accountRuns.get(accountKey) ?? 0;
    if (current >= MAX_ACCOUNT_RUNS) throw new ServiceUnavailableException('行程助手正在忙，请稍后重试');
    this.accountRuns.set(accountKey, current + 1);
    try { return await run(); } finally {
      const next = (this.accountRuns.get(accountKey) ?? 1) - 1;
      if (next <= 0) this.accountRuns.delete(accountKey); else this.accountRuns.set(accountKey, next);
    }
  }

  private async finishMemory(context: Awaited<ReturnType<TripConversationService['initialize']>>, thread: string, accountKey: string, snapshot: Partial<typeof state.State>) {
    if (snapshot.guest || !snapshot.pendingMemory) return;
    await context.personal.apply(accountKey, snapshot.pendingMemory);
    await context.graph.updateState({ configurable: { thread_id: thread, history_thread_id: accountKey } }, { pendingMemory: null }, 'finalize');
    snapshot.pendingMemory = null;
  }

  private async summaryMatches(context: Awaited<ReturnType<TripConversationService['initialize']>>, accountKey: string, memory: Partial<typeof state.State>) {
    // Legacy summaries remain readable; only newly anchored summaries claim provenance.
    const anchor = memory.summaryThrough;
    if (!anchor) return true;
    if (!memory.traceSession || !memory.summary || !Number.isSafeInteger(anchor.sequence) || anchor.sequence <= 0
      || anchor.sequence > (memory.historyCount ?? 0) || !memory.turns?.length) return false;
    return context.archive.matchesSummaryAnchor(accountKey, memory.traceSession, anchor, memory.turns[0].message.id);
  }

  // Legacy releases stored the active session's checkpoint on the account thread.
  // Fold any turns the archive is still missing into the archive on first access,
  // then clear the legacy thread so the migration runs exactly once.
  private async migrateLegacy(context: Awaited<ReturnType<TripConversationService['initialize']>>, accountKey: string) {
    const legacyConfig = { configurable: { thread_id: accountKey, history_thread_id: accountKey }, durability: 'sync' as const };
    const legacy = (await context.graph.getState(legacyConfig)).values as Partial<typeof state.State>;
    if (!legacy.turns?.length || !legacy.traceSession) return;
    const header = await context.archive.header(accountKey, legacy.traceSession);
    if (!header || (header.historyCount ?? 0) < (legacy.historyCount ?? legacy.traceTurn ?? legacy.turns.length)) {
      await context.archive.save(accountKey, legacy, true);
      await context.saver.deleteThread(accountKey);
    }
  }

  private async load(context: Awaited<ReturnType<TripConversationService['initialize']>>, thread: string, accountKey: string, sessionId: string) {
    const config = { configurable: { thread_id: thread, history_thread_id: accountKey }, durability: 'sync' as const };
    await context.archive.migrate(accountKey);
    const { values } = await context.graph.getState(config);
    const snapshot = values as Partial<typeof state.State>;
    await this.finishMemory(context, thread, accountKey, snapshot);
    if (snapshot.turns?.length && await this.summaryMatches(context, accountKey, snapshot)) return snapshot;
    const header = await context.archive.header(accountKey, sessionId);
    if (!header) return snapshot; // Mid-turn or freshly created session: keep raw checkpoint state.
    const page = await context.archive.page(accountKey, sessionId, undefined, MAX_TURNS);
    const restored: ConversationMemory = { turns: page.turns, traceSession: sessionId, traceTurn: header.traceTurn,
      historyCount: header.historyCount, summary: header.summary, summaryThrough: header.summaryThrough,
      previous: header.previous, unverifiedConstraints: header.unverifiedConstraints };
    if (!await this.summaryMatches(context, accountKey, restored)) throw new ServiceUnavailableException('摘要与历史不一致，请稍后重新加载；原始历史仍保留');
    await context.graph.updateState(config, { ...restored, exec: null }, 'finalize');
    return restored;
  }

  async read(accountId: string) { return { turns: (await this.page(accountId)).turns }; }

  async page(accountId: string, input: unknown = {}) {
    const parsed = pageSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException('无效的历史分页参数');
    const context = await this.getStore();
    const accountKey = this.historyThread(accountId);
    await this.migrateLegacy(context, accountKey);
    const explicit = parsed.data.sessionId !== undefined && parsed.data.sessionId !== null;
    const sessionId = explicit ? parsed.data.sessionId! : await context.archive.current(accountKey);
    if (!sessionId) return { sessionId: null, session: null, turns: [] as Turn[], hasMore: false, before: null };
    const thread = this.sessionThread(accountKey, sessionId);
    // A history read may repair checkpoints/archive rows. Concurrent instances
    // must serialize those repairs, not reject an otherwise read-only restore.
    return this.write(thread, async () => {
      if (!await context.archive.header(accountKey, sessionId)) {
        // A brand-new or mid-turn session has no materialized history yet.
        if (explicit) throw new NotFoundException('会话不存在');
        return { sessionId: null, session: null, turns: [] as Turn[], hasMore: false, before: null };
      }
      await this.load(context, thread, accountKey, sessionId);
      return context.archive.page(accountKey, sessionId, parsed.data.before);
    }, true);
  }

  async sessions(accountId: string, offset: unknown = 0, filter: unknown = {}) {
    const parsed = offsetSchema.safeParse(offset);
    const selected = sessionFilters.safeParse(filter);
    if (!parsed.success || !selected.success) throw new BadRequestException('无效的历史分页参数');
    const context = await this.getStore();
    const accountKey = this.historyThread(accountId);
    await context.archive.migrate(accountKey);
    await this.migrateLegacy(context, accountKey);
    return context.archive.sessions(accountKey, parsed.data, selected.data);
  }

  async regressionState(id: string) {
    const page = await this.page(id);
    return { sessionId: page.sessionId, turns: page.turns.map(turn => turn.message.id) };
  }

  private async withSession<T>(accountId: string, sessionId: unknown,
    run: (context: Awaited<ReturnType<TripConversationService['initialize']>>, accountKey: string, session: string) => Promise<T>) {
    const parsed = z.uuid().safeParse(sessionId);
    if (!parsed.success) throw new BadRequestException('无效的会话标识');
    const context = await this.getStore();
    const accountKey = this.historyThread(accountId);
    const thread = this.sessionThread(accountKey, parsed.data);
    return this.write(thread, async () => {
      if (!await context.archive.header(accountKey, parsed.data)) throw new NotFoundException('会话不存在');
      return run(context, accountKey, parsed.data);
    });
  }

  async resume(accountId: string, sessionId: unknown) {
    return this.withSession(accountId, sessionId, async (context, accountKey, session) => {
      const header = (await context.archive.header(accountKey, session))!;
      if (header.historyCount > 0 && header.first > header.historyCount) throw new GoneException('这段聊天记录已超过 90 天保留期限，请新建对话；不会重新生成旧回答。');
      if (header.archived) throw new ConflictException('请先恢复已归档的会话');
      const thread = this.sessionThread(accountKey, session);
      await this.load(context, thread, accountKey, session);
      await context.archive.setActive(accountKey, session);
      return context.archive.page(accountKey, session);
    });
  }

  async updateSession(accountId: string, sessionId: unknown, input: unknown) {
    const parsed = sessionPatch.safeParse(input);
    if (!parsed.success) throw new BadRequestException('请提供有效的会话名称、分组或归档状态');
    return this.withSession(accountId, sessionId, (context, accountKey, session) => context.archive.updateSession(accountKey, session, parsed.data));
  }

  async plans(accountId: string, sessionId: unknown, offset: unknown = 0) {
    const parsed = offsetSchema.safeParse(offset);
    if (!parsed.success) throw new BadRequestException('无效的行程分页参数');
    return this.withSession(accountId, sessionId, (context, accountKey, session) => context.archive.plans(accountKey, session, parsed.data));
  }

  async savePlan(accountId: string, sessionId: unknown, input: unknown) {
    const parsed = planSource.safeParse(input);
    if (!parsed.success) throw new BadRequestException('请选择有效的会话消息与目的地');
    return this.withSession(accountId, sessionId, (context, accountKey, session) => context.archive.savePlan(accountKey, session, parsed.data.messageId, parsed.data.city));
  }

  async updatePlan(accountId: string, sessionId: unknown, planId: unknown, input: unknown) {
    const parsed = planPatch.safeParse(input);
    const id = z.string().regex(/^[a-f0-9]{64}$/).safeParse(planId);
    if (!parsed.success || !id.success) throw new BadRequestException('请提供有效的行程名称、备注和版本');
    return this.withSession(accountId, sessionId, (context, accountKey, session) => context.archive.updatePlan(accountKey, session, id.data, parsed.data));
  }

  async send(accountId: string, input: unknown, reserve: () => Promise<void>) {
    return (await this.sendMessage(accountId, input, reserve)).turn;
  }

  async sendMessage(accountId: string, input: unknown, reserve: () => Promise<void>, emit?: TripStreamObserver, envelope?: (event: TripStreamEnvelope) => void, guest = false) {
    const parsed = messageSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException('请提供一条有效的对话消息');
    const context = await this.getStore();
    const accountKey = this.historyThread(accountId);
    await this.migrateLegacy(context, accountKey);
    // Resolve the lock key up front: an explicit session locks its own thread; an
    // undefined session follows the active pointer; a null session (a new conversation
    // or a retried first message) locks the account so concurrent same-ID sends merge
    // and a retried first message cannot double-charge across instances.
    let resolvedSession: string | null;
    let lockKey: string;
    if (parsed.data.sessionId) {
      resolvedSession = parsed.data.sessionId;
      lockKey = this.sessionThread(accountKey, resolvedSession);
    } else if (parsed.data.sessionId === null) {
      resolvedSession = null;
      lockKey = `${accountKey}:new-session`;
    } else {
      const active = await context.archive.current(accountKey);
      if (active) { resolvedSession = active; lockKey = this.sessionThread(accountKey, active); }
      else { resolvedSession = null; lockKey = `${accountKey}:new-session`; }
    }
    const running = this.pending.get(lockKey);
    if (running) {
      if (JSON.stringify(running.input) !== JSON.stringify(parsed.data)) throw new ConflictException('这个会话正在处理上一条消息，请稍后重试');
      if (running.waiters >= 8) throw new ServiceUnavailableException('行程助手正在忙，请稍后重试');
      running.waiters++;
      try {
        const result = await running.promise;
        emit?.({ type: 'start', sessionId: result.sessionId });
        if (envelope) await this.performMessage(accountId, parsed.data, reserve, undefined, envelope, guest, resolvedSession);
        return result;
      } finally { running.waiters--; }
    }
    if (this.pending.size >= MAX_CONCURRENT_WRITES) throw new ServiceUnavailableException('行程助手正在忙，请稍后重试');
    const operation = () => this.withAccountRun(accountKey, () => this.performMessage(accountId, parsed.data, reserve, emit, envelope, guest, resolvedSession));
    const promise = emit ? this.events.run(emit, operation) : operation();
    this.pending.set(lockKey, { input: parsed.data, promise, waiters: 0 });
    try { return await promise; } finally { this.pending.delete(lockKey); }
  }

  private async replaySaved(context: Awaited<ReturnType<TripConversationService['initialize']>>, accountKey: string, sessionId: string, turn: Turn, requestId: string, emit?: TripStreamObserver, envelope?: (event: TripStreamEnvelope) => void) {
    emit?.({ type: 'start', sessionId });
    if (envelope) {
      const key = { account: accountKey, session: sessionId, request: requestId };
      const owner = await context.journal.begin(key);
      if (owner) await context.journal.append(key, owner, { type: 'start', sessionId });
      const page = await context.journal.read(accountKey, requestId, sessionId, 0);
      if (!page.terminal) await context.journal.append(key, owner ?? page.owner, { type: 'result', reply: turn.reply, sessionId });
      (await context.journal.read(accountKey, requestId, sessionId, 0)).events.forEach(envelope);
    }
  }

  private async performMessage(accountId: string, input: z.infer<typeof messageSchema>, reserve: () => Promise<void>, emit?: TripStreamObserver, envelope?: (event: TripStreamEnvelope) => void, guest = false, resolvedSession: string | null = null) {
    const context = await this.getStore();
    const accountKey = this.historyThread(accountId);
    // resolvedSession is null only for a brand-new conversation, which is serialized
    // by the account-level lock already held by sendMessage.
    const lockThread = resolvedSession ? this.sessionThread(accountKey, resolvedSession) : `${accountKey}:new-session`;
    return this.write(lockThread, async () => {
      let sessionId: string;
      let snapshot: Partial<typeof state.State> | undefined;
      if (resolvedSession) {
        sessionId = resolvedSession;
        const thread = this.sessionThread(accountKey, sessionId);
        snapshot = await this.load(context, thread, accountKey, sessionId);
        await context.archive.save(accountKey, snapshot, true);
        const saved = snapshot.traceSession ? await context.archive.find(accountKey, sessionId, input.id) : undefined;
        if (saved) {
          if (saved.message.text !== input.text) throw new ConflictException('消息标识已使用');
          await this.replaySaved(context, accountKey, sessionId, saved, input.id, emit, envelope);
          return { turn: saved, sessionId };
        }
        if ((await context.archive.header(accountKey, sessionId))?.archived) throw new ConflictException('请先恢复已归档的会话');
      } else {
        // Brand-new conversation. A retried first message whose turn is already
        // committed to the active session replays instead of creating a new session.
        const active = await context.archive.current(accountKey);
        if (active) {
          const saved = await context.archive.find(accountKey, active, input.id);
          if (saved) {
            if (saved.message.text !== input.text) throw new ConflictException('消息标识已使用');
            await this.replaySaved(context, accountKey, active, saved, input.id, emit, envelope);
            return { turn: saved, sessionId: active };
          }
        }
        sessionId = randomUUID();
        snapshot = undefined;
        // Materialize the active pointer now so a retried first message (or a
        // mid-turn crash) resolves back to this session and resumes, not re-runs.
        await context.archive.setActive(accountKey, sessionId);
      }

      // A prior journal record for this (session, request) means the turn was
      // already claimed; never repeat a paid attempt or rewrite a committed turn.
      let prior: Awaited<ReturnType<TripStreamJournal['read']>> | undefined;
      try { prior = await context.journal.read(accountKey, input.id, sessionId, 0); }
      catch (error) { if (!(error instanceof NotFoundException)) throw error; }
      if (prior) {
        if (envelope) { prior.events.forEach(envelope); return Promise.reject(new ConflictException('回复处理未完成，请查看会话历史；不要重复发送问题')); }
        throw new ConflictException('回复处理未完成，请查看会话历史；不要重复发送问题');
      }

      const incoming = { id: input.id, text: input.text };
      const key = { account: accountKey, session: sessionId, request: input.id };
      let owner: string | null = null;
      let queue = Promise.resolve();
      let pendingWrites = 0;
      let pendingBytes = 0;
      let failure: unknown;
      if (envelope) {
        // Persist the actual new session before exposing start, so reconnects
        // and crashes cannot allocate a different journal key for this turn.
        if (!resolvedSession) await context.graph.updateState(this.sessionConfig(accountId, sessionId), { traceSession: sessionId, turns: [], traceTurn: 0, incoming: null }, 'finalize');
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
        const base = this.sessionConfig(accountId, sessionId);
        const invokeConfig = { ...base, recursionLimit: GRAPH_RECURSION_LIMIT,
          configurable: { ...base.configurable, deadlineAt: Date.now() + STEP_DEADLINE_MS } };
        const savedState = await context.graph.getState(base);
        const pending = savedState.values.incoming;
        const resuming = Boolean(savedState.next?.length && pending && pending.id === input.id && pending.text === input.text);
        const traceTurn = resuming ? savedState.values.traceTurn ?? 1
          : (snapshot?.traceTurn ?? snapshot?.turns?.length ?? 0) + 1;
        const result = await this.agent.traceTurn({ sessionId, turn: traceTurn }, async () => {
          if (savedState.next?.length) {
            // A message retry resumes the interrupted turn on its last completed step;
            // any other message discards the stale mid-turn state and starts cleanly.
            if (resuming) return context.graph.invoke(null, invokeConfig);
            await context.graph.updateState(base, { exec: null, incoming: null }, 'finalize');
          }
          try {
            return await context.graph.invoke({ incoming, traceSession: sessionId, guest,
              historyCount: snapshot?.historyCount ?? snapshot?.traceTurn ?? snapshot?.turns?.length ?? 0,
              traceTurn }, invokeConfig);
          } catch (error) {
            if (error instanceof Error && (error.name === 'GraphRecursionError'
              || 'lc_error_code' in error && (error as { lc_error_code?: string }).lc_error_code === 'GRAPH_RECURSION_LIMIT')) {
              throw new BadGatewayException('行程助手处理步骤超过上限，请简化需求后重试');
            }
            throw error;
          }
        });
        // Materialize the active pointer before archiving, so a failed archive write
        // never orphans a finished turn: a retried first message resolves the session
        // through the active pointer and re-runs only the archive repair.
        await context.archive.setActive(accountKey, sessionId);
        await context.archive.save(accountKey, result, true);
        await this.finishMemory(context, this.sessionThread(accountKey, sessionId), accountKey, result);
        return { turn: result.turns[result.turns.length - 1], sessionId: result.traceSession };
      };
      // Message IDs are unique within a conversation, not necessarily across new conversations.
      try {
        await reserve();
        const execute = () => this.budget ? this.budget.withQuestion(JSON.stringify([this.sessionThread(accountKey, sessionId), sessionId]), input.id, accountId, run) : run();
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
    return context.journal.read(this.historyThread(accountId), requestId, sessionId, after);
  }

  async reset(accountId: string, purgeRegression = false) {
    if (purgeRegression && !/^trip-regression:\d+:\d+$/.test(accountId)) throw new BadRequestException('无效的回归会话');
    const context = await this.getStore();
    const accountKey = this.historyThread(accountId);
    // A plain reset only detaches the active pointer; every session keeps its own
    // checkpoint and history so it can still be resumed later.
    if (!purgeRegression) {
      await context.archive.detach(accountKey);
      return;
    }
    await this.write(`${accountKey}:reset`, async () => {
      await context.personal.clear(accountKey);
      let sessions = (await context.archive.sessions(accountKey, 0)).sessions;
      while (sessions.length) {
        for (const session of sessions) {
          await context.saver.deleteThread(this.sessionThread(accountKey, session.id));
          await context.archive.purge(accountKey, session.id);
        }
        sessions = (await context.archive.sessions(accountKey, 0)).sessions;
      }
      await context.saver.deleteThread(accountKey);
      await context.archive.detach(accountKey);
      await context.archive.purgeLegacy(accountKey);
    }, true);
  }

  async onModuleDestroy() {
    const context = await this.store?.catch(() => undefined);
    try { if (context?.store instanceof PostgresStore) await context.store.stop(); }
    finally { await this.pool?.end(); }
  }
}
