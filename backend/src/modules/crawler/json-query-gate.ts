import { ScheduleError } from './hnair-json';

// Explicit local request policy, not a claimed upstream rate limit.
export const JSON_QUERY_CONCURRENCY = 4;
export const JSON_QUERY_START_INTERVAL_MS = 550;

export interface JsonQueryGateClock {
  now(): number;
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
}

function sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
    const abort = () => { cleanup(); reject(new Error('schedule_query_aborted')); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, milliseconds);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

// Monotonic time avoids wall-clock jumps; waitUntil also rechecks early timer wakeups.
const defaultClock: JsonQueryGateClock = { now: () => performance.now(), sleep };

type Waiter = { grant: () => void; reject: (error: Error) => void };

/** One gate per crawler task: bounded active operations and globally spaced starts. */
export class JsonQueryGate {
  private active = 0;
  private startTail: Promise<void> = Promise.resolve();
  private blocked = false;
  private nextStart = 0;
  private readonly waiters: Waiter[] = [];

  constructor(
    private readonly intervalMs = 2000,
    private readonly maxQueued = 16,
    private readonly maxActive = 1,
    private readonly clock: JsonQueryGateClock = defaultClock,
  ) {
    if (![1, 2, JSON_QUERY_CONCURRENCY].includes(maxActive)) throw new Error('invalid_schedule_concurrency');
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 0
      || (maxActive === 2 && intervalMs < 1000)
      || (maxActive === JSON_QUERY_CONCURRENCY && intervalMs < JSON_QUERY_START_INTERVAL_MS)) throw new Error('invalid_schedule_interval');
    if (!Number.isSafeInteger(maxQueued) || maxQueued < 0 || maxQueued > 16) throw new Error('invalid_schedule_queue');
  }

  private async waitUntil(deadline: number, signal: AbortSignal): Promise<void> {
    while (true) {
      signal.throwIfAborted();
      const remaining = deadline - this.clock.now();
      if (remaining <= 0) return;
      // Ceil plus the recheck loop keeps early timer wakeups from shortening the interval.
      await this.clock.sleep(Math.ceil(remaining), signal);
    }
  }

  private async acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Error('schedule_query_aborted');
    if (this.blocked) throw new Error('schedule_batch_rejected');
    if (this.active < this.maxActive) { this.active++; return; }
    if (this.waiters.length >= this.maxQueued) throw new Error('schedule_queue_full');
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => signal.removeEventListener('abort', abort);
      const waiter: Waiter = {
        grant: () => { cleanup(); resolve(); },
        reject: error => { cleanup(); reject(error); },
      };
      const abort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        waiter.reject(new Error('schedule_query_aborted'));
      };
      this.waiters.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  private async waitForStart(signal: AbortSignal): Promise<void> {
    await this.waitUntil(this.nextStart, signal);
    signal.throwIfAborted();
    if (this.blocked) throw new Error('schedule_batch_rejected');
  }

  async run<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      if (this.blocked) throw new Error('schedule_batch_rejected');
      let result!: Promise<T>;
      if (this.maxActive > 1) {
        const previous = this.startTail;
        let release!: () => void;
        this.startTail = new Promise<void>(resolve => { release = resolve; });
        try {
          await previous;
          if (this.blocked) throw new Error('schedule_batch_rejected');
          await this.waitForStart(signal);
          // Record the deadline immediately before entering the operation, before other waiters proceed.
          this.nextStart = this.clock.now() + this.intervalMs;
          result = operation();
        } finally { release(); }
      } else {
        await this.waitForStart(signal);
        this.nextStart = this.clock.now() + this.intervalMs;
        result = operation();
      }
      return await result;
    } catch (error) {
      if (error instanceof ScheduleError && error.code === 'schedule_upstream_rejected') {
        this.blocked = true;
        for (const waiter of this.waiters.splice(0)) waiter.reject(new Error('schedule_batch_rejected'));
      }
      if (signal.aborted) throw new Error('schedule_query_aborted');
      throw error;
    } finally {
      const next = this.waiters.shift();
      if (next) next.grant(); else this.active--;
    }
  }
}
