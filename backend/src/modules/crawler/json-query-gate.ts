import { ScheduleError } from './hnair-json';

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
    const abort = () => { cleanup(); reject(new Error('schedule_query_aborted')); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, milliseconds);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

type Waiter = { grant: () => void; reject: (error: Error) => void };

/** One gate per crawler task: serial starts, bounded queue, no retry after refusal. */
export class JsonQueryGate {
  private active = false;
  private blocked = false;
  private nextStart = 0;
  private readonly waiters: Waiter[] = [];

  constructor(private readonly intervalMs = 2000, private readonly maxQueued = 16) {}

  private async acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Error('schedule_query_aborted');
    if (this.blocked) throw new Error('schedule_batch_rejected');
    if (!this.active) { this.active = true; return; }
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

  async run<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      if (this.blocked) throw new Error('schedule_batch_rejected');
      const cooldown = Math.max(0, this.nextStart - Date.now());
      if (cooldown > 0) await wait(cooldown, signal);
      signal.throwIfAborted();
      this.nextStart = Date.now() + this.intervalMs;
      return await operation();
    } catch (error) {
      if (error instanceof ScheduleError && error.code === 'schedule_upstream_rejected') {
        this.blocked = true;
        for (const waiter of this.waiters.splice(0)) waiter.reject(new Error('schedule_batch_rejected'));
      }
      if (signal.aborted) throw new Error('schedule_query_aborted');
      throw error;
    } finally {
      const next = this.waiters.shift();
      if (next) next.grant(); else this.active = false;
    }
  }
}
