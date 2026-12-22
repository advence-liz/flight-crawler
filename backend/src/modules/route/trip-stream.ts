import type { Response } from 'express';
import type { TripStreamEnvelope } from './trip-stream-journal';
import type { ConversationTurn } from './trip-conversation-history';

export type TripToolName =
  | 'search_round_trips'
  | 'get_weather'
  | 'get_flight_data_coverage'
  | 'get_travel_calendar'
  | 'update_trip_requirements'
  | 'update_travel_memory';
export type TripToolEvent = {
  type: 'tool';
  id: string;
  name: TripToolName;
  label: string;
  status: 'running' | 'completed' | 'failed';
  summary: string;
  outcome?: 'ok' | 'empty' | 'excluded' | 'unverified' | 'error';
};
export type TripStreamEvent =
  | { type: 'start'; sessionId?: string }
  | { type: 'progress'; stage: 'searching' | 'answering' }
  | TripToolEvent
  | { type: 'text-delta'; delta: string }
  | { type: 'result'; reply: ConversationTurn['reply']; sessionId: string }
  | { type: 'error'; message: string };
export type TripStreamObserver = (event: TripStreamEvent) => void;

// Transport lifetime is deliberately independent of the paid, persisted turn.
// Slow/disconnected clients are detached, never allowed to accumulate memory or
// cancel server processing. A later same-ID request replays the completed turn.
export class TripSseWriter {
  private queue: string[] = [];
  private bytes = 0;
  private blocked = false;
  private closed = false;
  private ending = false;
  private drainTimer?: ReturnType<typeof setTimeout>;
  private readonly deadline: ReturnType<typeof setTimeout>;
  private readonly onClose = () => this.detach();
  private readonly onDrain = () => { this.blocked = false; this.clearDrainTimer(); this.flush(); };

  constructor(private readonly response: Response, private readonly maxBytes = 256 * 1024, private readonly drainTimeoutMs = 5000) {
    response.on('close', this.onClose);
    response.on('error', this.onClose);
    response.on('drain', this.onDrain);
    this.deadline = setTimeout(() => this.detach(true), 60_000);
    this.deadline.unref();
  }

  get disconnected() { return this.closed; }

  readonly emit = (event: TripStreamEvent | TripStreamEnvelope | { code: string; message: string }) => {
    if (this.closed || this.ending) return;
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    const size = Buffer.byteLength(frame);
    if (size + this.bytes > this.maxBytes) { this.detach(true); return; }
    this.queue.push(frame);
    this.bytes += size;
    this.flush();
  };

  finish() { this.ending = true; this.flush(); }

  private clearDrainTimer() { if (this.drainTimer) clearTimeout(this.drainTimer); this.drainTimer = undefined; }

  private detach(destroy = false) {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.bytes = 0;
    this.clearDrainTimer();
    clearTimeout(this.deadline);
    this.response.off('close', this.onClose);
    this.response.off('error', this.onClose);
    this.response.off('drain', this.onDrain);
    if (destroy) this.response.destroy();
  }

  private flush() {
    if (this.closed || this.blocked) return;
    try {
      while (this.queue.length) {
        const frame = this.queue.shift()!;
        this.bytes -= Buffer.byteLength(frame);
        if (!this.response.write(frame)) {
          this.blocked = true;
          this.drainTimer = setTimeout(() => this.detach(true), this.drainTimeoutMs);
          this.drainTimer.unref();
          return;
        }
      }
      if (this.ending) { this.response.end(); this.detach(); }
    } catch { this.detach(true); }
  }
}
