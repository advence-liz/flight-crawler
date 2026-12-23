import { BadRequestException, ConflictException, GoneException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { z } from 'zod/v4';
import type { tripSearchCriteria } from './ai-trip-intent';
import type { TripAgentService } from './trip-agent.service';
import type { SummaryAnchor } from './trip-context-memory';
import { setupHistoryExpiry } from '../maintenance/history-retention';
import { HISTORY_TOMBSTONE_KIND, isExpiredHistory } from './trip-history-expiry';

export type ConversationTurn = { message: { id: string; text: string }; reply: Awaited<ReturnType<TripAgentService['chat']>> };
export type ConversationMemory = {
  turns: ConversationTurn[];
  traceSession: string;
  traceTurn: number;
  historyCount: number;
  summary?: string;
  summaryThrough?: SummaryAnchor;
  previous?: z.infer<typeof tripSearchCriteria>;
  unverifiedConstraints?: string[];
};
type Header = Omit<ConversationMemory, 'turns'> & { title: string; first: number; group?: string; archived?: boolean };
export type SessionFilter = { q?: string; group?: string; archived?: boolean };
export type ConversationPlan = {
  id: string; title: string; notes: string; revision: number; createdAt: string; updatedAt: string;
  sourceMessageId: string; city: string; criteria: NonNullable<ConversationTurn['reply']['criteria']>;
  option: NonNullable<ConversationTurn['reply']['results']>['destinations'][number];
  crawledAt: string | null; unverifiedConstraints: string[];
};
type SessionRow = { session_id: string; value: Header; created_at: Date; updated_at: Date };
type LocalSession = { record: SessionRow; turns: Map<number, ConversationTurn>; plans: Map<string, ConversationPlan> };

export class TripConversationHistory {
  private readonly local = new Map<string, Map<string, LocalSession>>();
  private readonly active = new Map<string, string | null>();

  constructor(private readonly pool?: Pool) {}

  async setup() {
    if (!this.pool) return;
    await this.pool.query(`
      CREATE SCHEMA IF NOT EXISTS trip_chat;
      CREATE TABLE IF NOT EXISTS trip_chat.conversation_sessions (
        thread_id text NOT NULL, session_id text NOT NULL, value jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (thread_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS conversation_sessions_recent ON trip_chat.conversation_sessions (thread_id, updated_at DESC, session_id DESC);
      CREATE TABLE IF NOT EXISTS trip_chat.conversation_turns (
        thread_id text NOT NULL, session_id text NOT NULL, sequence bigint NOT NULL CHECK (sequence > 0),
        message_id text NOT NULL, value jsonb NOT NULL,
        PRIMARY KEY (thread_id, session_id, sequence), UNIQUE (thread_id, session_id, message_id),
        FOREIGN KEY (thread_id, session_id) REFERENCES trip_chat.conversation_sessions (thread_id, session_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS trip_chat.conversation_plans (
        thread_id text NOT NULL, session_id text NOT NULL, plan_id text NOT NULL, value jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (thread_id, session_id, plan_id),
        FOREIGN KEY (thread_id, session_id) REFERENCES trip_chat.conversation_sessions (thread_id, session_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS trip_chat.conversation_active (thread_id text PRIMARY KEY, session_id text)
    `);
    await setupHistoryExpiry(this.pool);
  }

  private async transaction<T>(run: (client: PoolClient) => Promise<T>) {
    const client = await this.pool!.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally { client.release(discard); }
  }

  async migrate(thread: string) {
    if (!this.pool) return;
    await this.transaction(async client => {
      if ((await client.query('SELECT 1 FROM trip_chat.conversation_active WHERE thread_id = $1', [thread])).rows.length) return;
      const legacy = (await client.query("SELECT to_regclass('trip_chat.store') AS name")).rows[0]?.name;
      let sessionId: string | null = null;
      if (legacy) {
        const inserted = await client.query<{ session_id: string }>(`INSERT INTO trip_chat.conversation_sessions (thread_id, session_id, value, created_at, updated_at)
          SELECT $1, key, value, created_at, updated_at FROM trip_chat.store WHERE namespace_path = $2
          ON CONFLICT DO NOTHING RETURNING session_id`, [thread, `tripconversations:${thread}`]);
        await client.query(`INSERT INTO trip_chat.conversation_turns (thread_id, session_id, sequence, message_id, value, recorded_at)
          SELECT $1, split_part(s.namespace_path, ':', 3), s.key::bigint, s.value->'message'->>'id', s.value, s.created_at
          FROM trip_chat.store s WHERE starts_with(s.namespace_path, $2)
          AND EXISTS (SELECT 1 FROM trip_chat.conversation_sessions c WHERE c.thread_id = $1 AND c.session_id = split_part(s.namespace_path, ':', 3))
          ON CONFLICT DO NOTHING`, [thread, `tripturns:${thread}:`]);
        // Repair interrupted legacy writes without changing timestamps or existing business headers.
        if (inserted.rows.length) await client.query(`WITH tails AS (
          SELECT session_id, MAX(sequence) AS last_sequence FROM trip_chat.conversation_turns
          WHERE thread_id = $1 AND session_id = ANY($2::text[]) GROUP BY session_id
        ) UPDATE trip_chat.conversation_sessions c SET value = c.value || jsonb_build_object(
          'historyCount', GREATEST(COALESCE((c.value->>'historyCount')::bigint, 0), tails.last_sequence),
          'traceTurn', GREATEST(COALESCE((c.value->>'traceTurn')::bigint, 0), tails.last_sequence)
        ) || COALESCE((
          SELECT jsonb_build_object('previous', t.value->'reply'->'criteria') FROM trip_chat.conversation_turns t
          WHERE t.thread_id = $1 AND t.session_id = c.session_id AND t.sequence > COALESCE((c.value->>'historyCount')::bigint, 0)
          AND (t.value->'reply') ? 'criteria' ORDER BY t.sequence DESC LIMIT 1
        ), '{}'::jsonb) || COALESCE((
          SELECT jsonb_build_object('unverifiedConstraints', t.value->'reply'->'unverifiedConstraints') FROM trip_chat.conversation_turns t
          WHERE t.thread_id = $1 AND t.session_id = c.session_id AND t.sequence > COALESCE((c.value->>'historyCount')::bigint, 0)
          AND (t.value->'reply') ? 'unverifiedConstraints' ORDER BY t.sequence DESC LIMIT 1
        ), '{}'::jsonb) FROM tails WHERE c.thread_id = $1 AND c.session_id = tails.session_id
        AND (tails.last_sequence > COALESCE((c.value->>'historyCount')::bigint, 0)
          OR tails.last_sequence > COALESCE((c.value->>'traceTurn')::bigint, 0))`, [thread, inserted.rows.map(row => row.session_id)]);
        await client.query(`INSERT INTO trip_chat.conversation_plans (thread_id, session_id, plan_id, value, created_at, updated_at)
          SELECT $1, split_part(s.namespace_path, ':', 3), s.key, s.value, s.created_at, s.updated_at
          FROM trip_chat.store s WHERE starts_with(s.namespace_path, $2)
          AND EXISTS (SELECT 1 FROM trip_chat.conversation_sessions c WHERE c.thread_id = $1 AND c.session_id = split_part(s.namespace_path, ':', 3))
          ON CONFLICT DO NOTHING`, [thread, `tripplans:${thread}:`]);
        sessionId = (await client.query("SELECT value->>'sessionId' AS id FROM trip_chat.store WHERE namespace_path = 'tripactive' AND key = $1", [thread])).rows[0]?.id ?? null;
      }
      await client.query('INSERT INTO trip_chat.conversation_active (thread_id, session_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [thread, sessionId]);
    });
  }

  private describe(item: SessionRow) {
    return { id: item.session_id, title: item.value.title, group: item.value.group ?? '', archived: item.value.archived === true,
      createdAt: item.created_at.toISOString(), updatedAt: item.updated_at.toISOString(),
      ...(item.value.historyCount > 0 && item.value.first > item.value.historyCount ? { expired: true } : {}) };
  }

  private async session(thread: string, session: string): Promise<SessionRow | undefined> {
    if (!this.pool) return this.local.get(thread)?.get(session)?.record;
    return (await this.pool.query<SessionRow>('SELECT session_id, value, created_at, updated_at FROM trip_chat.conversation_sessions WHERE thread_id = $1 AND session_id = $2', [thread, session])).rows[0];
  }

  async current(thread: string) {
    if (!this.pool) return this.active.get(thread);
    return (await this.pool.query<{ session_id: string | null }>('SELECT session_id FROM trip_chat.conversation_active WHERE thread_id = $1', [thread])).rows[0]?.session_id;
  }

  async header(thread: string, session: string) {
    const value = (await this.session(thread, session))?.value;
    return value ? structuredClone(value) : undefined;
  }

  async save(thread: string, memory: Partial<ConversationMemory>, activate = true) {
    if (!memory.turns?.length || !memory.traceSession) return;
    const session = memory.traceSession;
    const count = memory.historyCount ?? memory.traceTurn ?? memory.turns.length;
    const first = count - memory.turns.length + 1;
    const next = (old?: Header): Header => ({
      traceSession: session, traceTurn: memory.traceTurn ?? old?.traceTurn ?? count, historyCount: count,
      summary: memory.summary ?? old?.summary, summaryThrough: memory.summaryThrough ?? old?.summaryThrough, previous: memory.previous ?? old?.previous,
      unverifiedConstraints: memory.unverifiedConstraints ?? old?.unverifiedConstraints,
      first: old?.first ?? first, title: old?.title ?? memory.turns![0].message.text.slice(0, 80),
      ...(old?.group === undefined ? {} : { group: old.group }),
      ...(old?.archived === undefined ? {} : { archived: old.archived }),
    });
    if (!this.pool) {
      const records = this.local.get(thread) ?? new Map<string, LocalSession>();
      const old = records.get(session);
      if (!old || old.record.value.historyCount < count) {
        const now = new Date();
        const turns = new Map(old?.turns);
        for (const [index, turn] of memory.turns.entries()) if (!turns.has(first + index)) turns.set(first + index, structuredClone(turn));
        records.set(session, { record: { session_id: session, value: structuredClone(next(old?.record.value)), created_at: old?.record.created_at ?? now, updated_at: now }, turns, plans: old?.plans ?? new Map() });
        this.local.set(thread, records);
      }
      if (activate) this.active.set(thread, session);
      return;
    }
    await this.transaction(async client => {
      const old = (await client.query<{ value: Header }>('SELECT value FROM trip_chat.conversation_sessions WHERE thread_id = $1 AND session_id = $2 FOR UPDATE', [thread, session])).rows[0]?.value;
      if (!old || old.historyCount < count) {
        await client.query(`INSERT INTO trip_chat.conversation_sessions (thread_id, session_id, value) VALUES ($1, $2, $3::jsonb)
          ON CONFLICT (thread_id, session_id) DO UPDATE SET value = EXCLUDED.value, updated_at = clock_timestamp()`, [thread, session, JSON.stringify(next(old))]);
        for (const [index, turn] of memory.turns!.entries()) {
          if (old && first + index <= old.historyCount) continue;
          await client.query('INSERT INTO trip_chat.conversation_turns (thread_id, session_id, sequence, message_id, value) VALUES ($1, $2, $3, $4, $5::jsonb)', [thread, session, first + index, turn.message.id, JSON.stringify(turn)]);
        }
      }
      if (activate) await client.query(`INSERT INTO trip_chat.conversation_active (thread_id, session_id) VALUES ($1, $2)
        ON CONFLICT (thread_id) DO UPDATE SET session_id = EXCLUDED.session_id`, [thread, session]);
    });
  }

  async setActive(thread: string, session: string | null) {
    if (this.pool) await this.pool.query(`INSERT INTO trip_chat.conversation_active (thread_id, session_id) VALUES ($1, $2)
      ON CONFLICT (thread_id) DO UPDATE SET session_id = EXCLUDED.session_id`, [thread, session]);
    else this.active.set(thread, session);
  }

  async sequenceForMessage(thread: string, session: string, id: string): Promise<number | undefined> {
    if (!this.pool) return [...(this.local.get(thread)?.get(session)?.turns ?? [])].find(([, turn]) => turn.message.id === id)?.[0];
    const row = (await this.pool.query('SELECT sequence FROM trip_chat.conversation_turns WHERE thread_id=$1 AND session_id=$2 AND message_id=$3 AND value->>\'kind\' IS DISTINCT FROM $4', [thread, session, id, HISTORY_TOMBSTONE_KIND])).rows[0];
    return row ? Number(row.sequence) : undefined;
  }

  async matchesSummaryAnchor(thread: string, session: string, anchor: SummaryAnchor, firstRecentId: string): Promise<boolean> {
    if (!this.pool) {
      const record = this.local.get(thread)?.get(session); if (!record) return false;
      const recent = await this.sequenceForMessage(thread, session, firstRecentId); if (!recent) return false;
      const prior = [...record.turns].filter(([n, value]) => n >= record.record.value.first && n < recent && !isExpiredHistory(value)).sort(([a], [b]) => b - a)[0];
      return prior?.[0] === anchor.sequence && prior?.[1].message.id === anchor.messageId;
    }
    return Boolean((await this.pool.query(`SELECT EXISTS(SELECT 1 FROM trip_chat.conversation_turns a
      JOIN trip_chat.conversation_sessions s USING(thread_id,session_id)
      WHERE a.thread_id=$1 AND a.session_id=$2 AND a.sequence=$3 AND a.message_id=$4 AND a.value->>'kind' IS DISTINCT FROM $6
      AND a.sequence>=COALESCE((s.value->>'first')::bigint,1) AND a.sequence=(
        SELECT t.sequence FROM trip_chat.conversation_turns t JOIN trip_chat.conversation_turns r ON r.thread_id=t.thread_id AND r.session_id=t.session_id
        WHERE t.thread_id=$1 AND t.session_id=$2 AND r.message_id=$5 AND t.sequence<r.sequence
          AND t.value->>'kind' IS DISTINCT FROM $6 ORDER BY t.sequence DESC LIMIT 1)) AS valid`,
    [thread, session, anchor.sequence, anchor.messageId, firstRecentId, HISTORY_TOMBSTONE_KIND])).rows[0]?.valid);
  }

  async find(thread: string, session: string, messageId: string) {
    if (!this.pool) {
      const turn = [...(this.local.get(thread)?.get(session)?.turns.values() ?? [])].find(item => item.message.id === messageId);
      return turn ? structuredClone(turn) : undefined;
    }
    const value = (await this.pool.query<{ value: ConversationTurn }>('SELECT value FROM trip_chat.conversation_turns WHERE thread_id = $1 AND session_id = $2 AND message_id = $3', [thread, session, messageId])).rows[0]?.value;
    if (isExpiredHistory(value)) throw new GoneException({ code: 'HISTORY_EXPIRED', message: '聊天记录已超过 90 天保留期限并清理，请使用新消息开始规划；不会重新生成旧回答。' });
    return value;
  }

  async page(thread: string, session: string, before?: number | null, limit = 20) {
    const record = await this.session(thread, session);
    if (!record) throw new NotFoundException('会话不存在');
    const end = Math.min(before == null ? record.value.historyCount + 1 : before, record.value.historyCount + 1);
    const rows: { sequence: number; value: ConversationTurn }[] = this.pool ? (await this.pool.query(`SELECT sequence,value FROM trip_chat.conversation_turns
      WHERE thread_id=$1 AND session_id=$2 AND sequence >= $3 AND sequence < $4 AND value->>'kind' IS DISTINCT FROM $5
      ORDER BY sequence DESC LIMIT $6`, [thread, session, record.value.first, end, HISTORY_TOMBSTONE_KIND, limit + 1])).rows.map(row => ({ sequence: Number(row.sequence), value: row.value }))
      : [...this.local.get(thread)!.get(session)!.turns.entries()].filter(([n, value]) => n >= record.value.first && n < end && !isExpiredHistory(value))
        .sort(([a], [b]) => b - a).slice(0, limit + 1).map(([sequence, value]) => ({ sequence, value: structuredClone(value) }));
    const selected = rows.slice(0, limit).reverse();
    const hasMore = rows.length > limit;
    return { sessionId: session, session: this.describe(record), turns: selected.map(row => row.value), hasMore, before: hasMore ? selected[0].sequence : null };
  }

  async sessions(thread: string, offset: number, filter: SessionFilter = {}) {
    let records: SessionRow[];
    if (this.pool) {
      const params: unknown[] = [thread, 21, offset];
      const conditions = ['thread_id = $1'];
      if (filter.q) {
        params.push(filter.q);
        conditions.push(`(strpos(lower(value->>'title'), lower($${params.length}::text)) > 0 OR strpos(lower(COALESCE(value->>'group', '')), lower($${params.length}::text)) > 0)`);
      }
      if (filter.group !== undefined) { params.push(filter.group); conditions.push(`COALESCE(value->>'group', '') = $${params.length}`); }
      if (filter.archived !== undefined) { params.push(String(filter.archived)); conditions.push(`COALESCE(value->>'archived', 'false') = $${params.length}`); }
      records = (await this.pool.query<SessionRow>(`SELECT session_id, value, created_at, updated_at FROM trip_chat.conversation_sessions
        WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC, session_id DESC LIMIT $2 OFFSET $3`, params)).rows;
    } else {
      records = [...(this.local.get(thread)?.values() ?? [])].map(item => item.record)
        .filter(item => (!filter.q || `${item.value.title}\n${item.value.group ?? ''}`.toLocaleLowerCase().includes(filter.q.toLocaleLowerCase()))
          && (filter.group === undefined || (item.value.group ?? '') === filter.group)
          && (filter.archived === undefined || (item.value.archived === true) === filter.archived))
        .sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime() || b.session_id.localeCompare(a.session_id)).slice(offset, offset + 21);
    }
    return { sessions: records.slice(0, 20).map(record => this.describe(record)), nextOffset: records.length > 20 ? offset + 20 : null };
  }

  async updateSession(thread: string, session: string, patch: { title?: string; group?: string; archived?: boolean }) {
    const header = await this.header(thread, session);
    if (!header) throw new NotFoundException('会话不存在');
    if (this.pool) await this.pool.query(`UPDATE trip_chat.conversation_sessions SET value = value || $3::jsonb, updated_at = clock_timestamp()
      WHERE thread_id = $1 AND session_id = $2`, [thread, session, JSON.stringify(patch)]);
    else { const item = this.local.get(thread)!.get(session)!; item.record.value = { ...header, ...patch }; item.record.updated_at = new Date(); }
    return (await this.page(thread, session, undefined, 1)).session;
  }

  async plans(thread: string, session: string, offset = 0) {
    if (!await this.header(thread, session)) throw new NotFoundException('会话不存在');
    const records = this.pool ? (await this.pool.query<{ value: ConversationPlan }>(`SELECT value FROM trip_chat.conversation_plans WHERE thread_id = $1 AND session_id = $2
      ORDER BY created_at DESC, plan_id DESC LIMIT 21 OFFSET $3`, [thread, session, offset])).rows.map(row => row.value)
      : [...this.local.get(thread)!.get(session)!.plans.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)).slice(offset, offset + 21);
    return { plans: structuredClone(records.slice(0, 20)), nextOffset: records.length > 20 ? offset + 20 : null };
  }

  private async plan(thread: string, session: string, id: string) {
    if (this.pool) return (await this.pool.query<{ value: ConversationPlan }>('SELECT value FROM trip_chat.conversation_plans WHERE thread_id = $1 AND session_id = $2 AND plan_id = $3', [thread, session, id])).rows[0]?.value;
    const value = this.local.get(thread)?.get(session)?.plans.get(id);
    return value ? structuredClone(value) : undefined;
  }

  async savePlan(thread: string, session: string, sourceMessageId: string, city: string) {
    if (!await this.header(thread, session)) throw new NotFoundException('会话不存在');
    const turn = await this.find(thread, session, sourceMessageId);
    const option = turn?.reply.results?.destinations.find(item => item.city === city);
    if (!option || !turn?.reply.criteria || !turn.reply.results) throw new BadRequestException('请从这段会话的真实航班候选中选择方案');
    const id = createHash('sha256').update(JSON.stringify([sourceMessageId, city])).digest('hex');
    const old = await this.plan(thread, session, id);
    if (old) return old;
    const now = new Date().toISOString();
    const plan: ConversationPlan = { id, title: `${turn.reply.criteria.origin}往返${city}`, notes: '', revision: 1,
      createdAt: now, updatedAt: now, sourceMessageId, city, criteria: turn.reply.criteria, option,
      crawledAt: turn.reply.results.crawledAt, unverifiedConstraints: turn.reply.unverifiedConstraints ?? [] };
    if (this.pool) {
      await this.pool.query(`INSERT INTO trip_chat.conversation_plans (thread_id, session_id, plan_id, value) VALUES ($1, $2, $3, $4::jsonb)
        ON CONFLICT DO NOTHING`, [thread, session, id, JSON.stringify(plan)]);
      return (await this.plan(thread, session, id))!;
    }
    this.local.get(thread)!.get(session)!.plans.set(id, structuredClone(plan));
    return plan;
  }

  async updatePlan(thread: string, session: string, id: string, patch: { revision: number; title?: string; notes?: string }) {
    if (!await this.header(thread, session)) throw new NotFoundException('会话不存在');
    const old = await this.plan(thread, session, id);
    if (!old) throw new NotFoundException('行程草案不存在');
    if (old.revision !== patch.revision) throw new ConflictException('行程已在其他页面修改，请重新加载后再保存');
    const plan: ConversationPlan = { ...old, ...patch, revision: old.revision + 1, updatedAt: new Date().toISOString() };
    if (this.pool) {
      const updated = await this.pool.query(`UPDATE trip_chat.conversation_plans SET value = $4::jsonb, updated_at = clock_timestamp()
        WHERE thread_id = $1 AND session_id = $2 AND plan_id = $3 AND (value->>'revision')::bigint = $5`, [thread, session, id, JSON.stringify(plan), patch.revision]);
      if (!updated.rowCount) throw new ConflictException('行程已在其他页面修改，请重新加载后再保存');
    } else this.local.get(thread)!.get(session)!.plans.set(id, structuredClone(plan));
    return plan;
  }

  async detach(thread: string) {
    await this.setActive(thread, null);
  }

  async purgeLegacy(thread: string) {
    if (!this.pool) return;
    await this.transaction(async client => {
      if (!(await client.query("SELECT to_regclass('trip_chat.store') AS name")).rows[0]?.name) return;
      await client.query(`DELETE FROM trip_chat.store WHERE (namespace_path = 'tripactive' AND key = $1)
        OR namespace_path = $2 OR starts_with(namespace_path, $3) OR starts_with(namespace_path, $4) OR starts_with(namespace_path, $5)`,
      [thread, `tripconversations:${thread}`, `tripturns:${thread}:`, `tripmessages:${thread}:`, `tripplans:${thread}:`]);
    });
  }

  async purge(thread: string, session: string) {
    if (this.pool) await this.pool.query('DELETE FROM trip_chat.conversation_sessions WHERE thread_id = $1 AND session_id = $2', [thread, session]);
    else this.local.get(thread)?.delete(session);
  }
}
