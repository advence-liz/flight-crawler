import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { BaseStore } from '@langchain/langgraph';
import type { z } from 'zod/v4';
import type { tripSearchCriteria } from './ai-trip-intent';
import type { TripAgentService } from './trip-agent.service';

export type ConversationTurn = { message: { id: string; text: string }; reply: Awaited<ReturnType<TripAgentService['chat']>> };
export type ConversationMemory = {
  turns: ConversationTurn[];
  traceSession: string;
  traceTurn: number;
  historyCount: number;
  summary?: string;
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
type StoredItem = { key: string; value: Record<string, unknown>; createdAt: Date; updatedAt: Date };

export class TripConversationHistory {
  constructor(readonly store: BaseStore, private readonly pool?: Pool) {}

  private describe(item: StoredItem) {
    return { id: item.key, title: item.value.title as string, group: (item.value.group as string | undefined) ?? '',
      archived: item.value.archived === true, createdAt: item.createdAt.toISOString(), updatedAt: item.updatedAt.toISOString() };
  }

  async current(thread: string) {
    return (await this.store.get(['tripactive'], thread))?.value.sessionId as string | null | undefined;
  }

  async header(thread: string, session: string) {
    return (await this.store.get(['tripconversations', thread], session))?.value as Header | undefined;
  }

  async save(thread: string, memory: Partial<ConversationMemory>) {
    if (!memory.turns?.length || !memory.traceSession) return;
    const session = memory.traceSession;
    const count = memory.historyCount ?? memory.traceTurn ?? memory.turns.length;
    const first = count - memory.turns.length + 1;
    const old = await this.header(thread, session);
    if (!old || old.historyCount < count) {
      for (const [index, turn] of memory.turns.entries()) {
        const sequence = first + index;
        if (old && sequence <= old.historyCount) continue;
        await this.store.put(['tripturns', thread, session], String(sequence), turn, false);
        await this.store.put(['tripmessages', thread, session], turn.message.id, { sequence }, false);
      }
      const { turns, ...state } = memory;
      // Publish the cursor only after every raw turn and deduplication key is durable.
      await this.store.put(['tripconversations', thread], session, { ...old, ...state, historyCount: count,
        first: old?.first ?? first, title: old?.title ?? turns[0].message.text.slice(0, 80) }, false);
    }
    await this.store.put(['tripactive'], thread, { sessionId: session }, false);
  }

  async find(thread: string, session: string, messageId: string) {
    const index = await this.store.get(['tripmessages', thread, session], messageId);
    if (!index) return;
    return (await this.store.get(['tripturns', thread, session], String(index.value.sequence)))?.value as ConversationTurn | undefined;
  }

  async page(thread: string, session: string, before?: number | null, limit = 20) {
    const record = await this.store.get(['tripconversations', thread], session);
    if (!record) throw new NotFoundException('会话不存在');
    const header = record.value as Header;
    const end = Math.min(before == null ? header.historyCount + 1 : before, header.historyCount + 1);
    const start = Math.max(header.first, end - limit);
    const operations = Array.from({ length: Math.max(0, end - start) }, (_, index) => ({
      namespace: ['tripturns', thread, session], key: String(start + index),
    }));
    const records = await this.store.batch(operations);
    const turns = records.filter(record => record !== null).map(record => record!.value as ConversationTurn);
    return { sessionId: session, session: this.describe(record), turns, hasMore: start > header.first, before: start > header.first ? start : null };
  }

  async sessions(thread: string, offset: number, filter: SessionFilter = {}) {
    let records: StoredItem[];
    if (this.pool) {
      const params: unknown[] = [`tripconversations:${thread}`, 21, offset];
      const conditions = ['namespace_path = $1'];
      if (filter.q) {
        params.push(filter.q);
        conditions.push(`(strpos(lower(value->>'title'), lower($${params.length}::text)) > 0 OR strpos(lower(COALESCE(value->>'group', '')), lower($${params.length}::text)) > 0)`);
      }
      if (filter.group !== undefined) {
        params.push(filter.group);
        conditions.push(`COALESCE(value->>'group', '') = $${params.length}`);
      }
      if (filter.archived !== undefined) {
        params.push(String(filter.archived));
        conditions.push(`COALESCE(value->>'archived', 'false') = $${params.length}`);
      }
      const result = await this.pool.query<{ key: string; value: Record<string, unknown>; created_at: Date; updated_at: Date }>(
        `SELECT key, value, created_at, updated_at FROM trip_chat.store WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC, key DESC LIMIT $2 OFFSET $3`, params);
      records = result.rows.map(row => ({ ...row, createdAt: row.created_at, updatedAt: row.updated_at }));
    } else {
      records = (await this.store.search(['tripconversations', thread], { limit: 1_000_021 }))
        .filter(item => (!filter.q || `${item.value.title}\n${item.value.group ?? ''}`.toLocaleLowerCase().includes(filter.q.toLocaleLowerCase()))
          && (filter.group === undefined || (item.value.group ?? '') === filter.group)
          && (filter.archived === undefined || (item.value.archived === true) === filter.archived))
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || b.key.localeCompare(a.key)).slice(offset, offset + 21);
    }
    return { sessions: records.slice(0, 20).map(record => this.describe(record)), nextOffset: records.length > 20 ? offset + 20 : null };
  }

  async updateSession(thread: string, session: string, patch: { title?: string; group?: string; archived?: boolean }) {
    const header = await this.header(thread, session);
    if (!header) throw new NotFoundException('会话不存在');
    await this.store.put(['tripconversations', thread], session, { ...header, ...patch }, false);
    return (await this.page(thread, session, undefined, 1)).session;
  }

  async plans(thread: string, session: string, offset = 0) {
    if (!await this.header(thread, session)) throw new NotFoundException('会话不存在');
    const records = await this.store.search(['tripplans', thread, session], { limit: 21, offset });
    return { plans: records.slice(0, 20).map(record => record.value as ConversationPlan), nextOffset: records.length > 20 ? offset + 20 : null };
  }

  async savePlan(thread: string, session: string, sourceMessageId: string, city: string) {
    if (!await this.header(thread, session)) throw new NotFoundException('会话不存在');
    const turn = await this.find(thread, session, sourceMessageId);
    const option = turn?.reply.results?.destinations.find(item => item.city === city);
    if (!option || !turn?.reply.criteria || !turn.reply.results) throw new BadRequestException('请从这段会话的真实航班候选中选择方案');
    const id = createHash('sha256').update(JSON.stringify([sourceMessageId, city])).digest('hex');
    const namespace = ['tripplans', thread, session];
    const old = await this.store.get(namespace, id);
    if (old) return old.value as ConversationPlan;
    const now = new Date().toISOString();
    const plan: ConversationPlan = { id, title: `${turn.reply.criteria.origin}往返${city}`, notes: '', revision: 1,
      createdAt: now, updatedAt: now, sourceMessageId, city, criteria: turn.reply.criteria, option,
      crawledAt: turn.reply.results.crawledAt, unverifiedConstraints: turn.reply.unverifiedConstraints ?? [] };
    await this.store.put(namespace, id, plan, false);
    return plan;
  }

  async updatePlan(thread: string, session: string, id: string, patch: { revision: number; title?: string; notes?: string }) {
    if (!await this.header(thread, session)) throw new NotFoundException('会话不存在');
    const namespace = ['tripplans', thread, session];
    const old = (await this.store.get(namespace, id))?.value as ConversationPlan | undefined;
    if (!old) throw new NotFoundException('行程草案不存在');
    if (old.revision !== patch.revision) throw new ConflictException('行程已在其他页面修改，请重新加载后再保存');
    const plan: ConversationPlan = { ...old, ...patch, revision: old.revision + 1, updatedAt: new Date().toISOString() };
    await this.store.put(namespace, id, plan, false);
    return plan;
  }

  async detach(thread: string) { await this.store.put(['tripactive'], thread, { sessionId: null }, false); }

  async purge(thread: string, session: string) {
    const header = await this.header(thread, session);
    if (!header) return;
    for (let sequence = header.first; sequence <= header.historyCount; sequence++) {
      const turn = (await this.store.get(['tripturns', thread, session], String(sequence)))?.value as ConversationTurn | undefined;
      if (turn) await this.store.delete(['tripmessages', thread, session], turn.message.id);
      await this.store.delete(['tripturns', thread, session], String(sequence));
    }
    let plans = (await this.plans(thread, session)).plans;
    while (plans.length) {
      for (const plan of plans) await this.store.delete(['tripplans', thread, session], plan.id);
      plans = (await this.plans(thread, session)).plans;
    }
    await this.store.delete(['tripconversations', thread], session);
  }
}
