import { BadRequestException, ConflictException, HttpException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { TripStreamEvent } from './trip-stream';

export type TripStreamEnvelope = { id: number; requestId: string; event: TripStreamEvent };
export type StreamKey = { account: string; session: string; request: string };
type Record = { owner: string; events: TripStreamEnvelope[]; bytes: number; terminal: boolean; expires: number; session: string };
const unavailable = () => new ServiceUnavailableException({ code: 'STREAM_UNAVAILABLE', message: '回复恢复暂不可用，请查看会话历史；不要重复发送问题' });

// The caller holds the existing account write lock. A request can be claimed
// once only: no lease takeover may repeat a paid attempt after a process dies.
export class TripStreamJournal {
  private readonly memory = new Map<string, Record>();
  constructor(private readonly pool?: Pool, private readonly now = Date.now, private readonly maxEvents = 2000, private readonly maxBytes = 2 * 1024 * 1024) {
    if (!pool && process.env.NODE_ENV !== 'test') throw unavailable();
  }

  async setup() {
    await this.pool?.query(`CREATE TABLE IF NOT EXISTS trip_chat.stream_requests (
      account TEXT NOT NULL, session TEXT NOT NULL, request TEXT NOT NULL, owner TEXT NOT NULL,
      events JSONB NOT NULL DEFAULT '[]'::jsonb, bytes INTEGER NOT NULL DEFAULT 0,
      terminal BOOLEAN NOT NULL DEFAULT FALSE, expires BIGINT NOT NULL,
      PRIMARY KEY (account, session, request))`);
    await this.pool?.query('CREATE INDEX IF NOT EXISTS stream_requests_expiry ON trip_chat.stream_requests (expires)');
  }

  private key(key: StreamKey) { return JSON.stringify([key.account, key.session, key.request]); }
  private async safe<T>(run: () => Promise<T>) {
    try { return await run(); } catch (error) { if (error instanceof HttpException) throw error; throw unavailable(); }
  }

  async begin(key: StreamKey): Promise<string | null> {
    return this.safe(async () => {
      const owner = randomUUID();
      const expires = this.now() + 7 * 24 * 60 * 60 * 1000;
      if (this.pool) {
        // Keep tiny tombstones so old IDs never revive. Purge expired payloads
        // in bounded batches only on the producer path, never on GET.
        await this.pool.query(`UPDATE trip_chat.stream_requests SET events = '[]'::jsonb, bytes = 0
          WHERE (account, session, request) IN (SELECT account, session, request FROM trip_chat.stream_requests
          WHERE expires < $1 AND bytes > 0 LIMIT 32)`, [this.now()]);
        const result = await this.pool.query(`INSERT INTO trip_chat.stream_requests (account, session, request, owner, expires)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING owner`, [key.account, key.session, key.request, owner, expires]);
        return result.rowCount ? owner : null;
      }
      if (this.memory.has(this.key(key))) return null;
      this.memory.set(this.key(key), { owner, expires, terminal: false, bytes: 0, events: [], session: key.session });
      return owner;
    });
  }

  async append(key: StreamKey, owner: string, event: TripStreamEvent): Promise<TripStreamEnvelope | null> {
    return this.safe(async () => {
      const terminal = event.type === 'result' || event.type === 'error';
      // Reserve one slot and 4 KiB for an explicit terminal failure.
      const limit = terminal ? this.maxEvents : this.maxEvents - 1;
      const byteLimit = terminal ? this.maxBytes : this.maxBytes - Math.min(4096, Math.floor(this.maxBytes / 4));
      if (this.pool) {
        const client = await this.pool.connect();
        try {
          await client.query('BEGIN');
          const { rows } = await client.query<{ owner: string; terminal: boolean; count: number; bytes: number; expires: string }>(
            `SELECT owner, terminal, jsonb_array_length(events) AS count, bytes, expires FROM trip_chat.stream_requests
             WHERE account=$1 AND session=$2 AND request=$3 FOR UPDATE`, [key.account, key.session, key.request]);
          const record = rows[0];
          if (!record || record.owner !== owner || record.terminal || Number(record.expires) < this.now()) return null;
          const frame = { id: record.count + 1, requestId: key.request, event };
          const payload = JSON.stringify(frame);
          const bytes = Buffer.byteLength(payload);
          if (frame.id > limit || record.bytes + bytes > byteLimit) throw unavailable();
          await client.query(`UPDATE trip_chat.stream_requests SET events = events || $4::jsonb, bytes = bytes + $5, terminal = $6
            WHERE account=$1 AND session=$2 AND request=$3`, [key.account, key.session, key.request, JSON.stringify([frame]), bytes, terminal]);
          await client.query('COMMIT');
          return frame;
        } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); }
      }
      const record = this.memory.get(this.key(key));
      if (!record || record.owner !== owner || record.terminal || record.expires < this.now()) return null;
      const frame = { id: record.events.length + 1, requestId: key.request, event };
      const bytes = Buffer.byteLength(JSON.stringify(frame));
      if (frame.id > limit || record.bytes + bytes > byteLimit) throw unavailable();
      record.events.push(frame); record.bytes += bytes; record.terminal = terminal;
      return frame;
    });
  }

  async read(account: string, request: string, session: string | undefined, after: number) {
    return this.safe(async () => {
      if (!Number.isSafeInteger(after) || after < 0) throw new BadRequestException('无效的回复恢复游标');
      let records: (Record & { eventCount: number })[];
      if (this.pool) {
        // Keep the full count for cursor validation, but transfer only unseen
        // frames. Expired/out-of-range reads need metadata, never old payloads.
        const { rows } = await this.pool.query(`SELECT owner, bytes, terminal, expires, session,
          jsonb_array_length(events) AS event_count,
          CASE WHEN expires < $5 OR $4::bigint > jsonb_array_length(events) THEN '[]'::jsonb
            ELSE jsonb_path_query_array(events, '$[*] ? (@.id > $after)', jsonb_build_object('after', $4::bigint)) END AS events
          FROM trip_chat.stream_requests
          WHERE account=$1 AND request=$2 AND ($3::text IS NULL OR session=$3) LIMIT 2`, [account, request, session ?? null, after, this.now()]);
        records = rows.map(row => ({ ...row, expires: Number(row.expires), eventCount: Number(row.event_count) }));
      } else {
        records = [...this.memory.entries()].filter(([key]) => {
          const [a, s, r] = JSON.parse(key); return a === account && r === request && (!session || s === session);
        }).map(([, record]) => ({ ...record, eventCount: record.events.length }));
      }
      if (!records.length) throw new NotFoundException('回复记录不存在');
      if (records.length > 1) throw new ConflictException('请提供会话标识以恢复回复');
      const record = records[0];
      if (record.expires < this.now()) throw new HttpException({ code: 'CURSOR_EXPIRED', message: '回复恢复记录已过期，请查看会话历史' }, 410);
      if (!Number.isSafeInteger(record.eventCount) || record.eventCount < 0) throw unavailable();
      if (after > record.eventCount) throw new BadRequestException('无效的回复恢复游标');
      return { owner: record.owner, sessionId: record.session, terminal: record.terminal, events: record.events.filter(event => event.id > after) };
    });
  }
}
