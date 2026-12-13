import { JsonQueryGate } from './json-query-gate';
import { ScheduleError } from './hnair-json';

describe('JSON queries have a shared bounded serial gate', () => {
  afterEach(() => jest.useRealTimers());
  it('serializes queries across dates and spaces starts', async () => {
    jest.useFakeTimers();
    const gate = new JsonQueryGate(2000);
    const starts: number[] = [];
    const query = jest.fn(async () => { starts.push(Date.now()); });
    const a = gate.run(query, new AbortController().signal);
    const b = gate.run(query, new AbortController().signal);
    await jest.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(2000);
    await Promise.all([a, b]);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(2000);
  });
  it('rejects queue overflow without starting another operation', async () => {
    const gate = new JsonQueryGate(0, 1);
    let release!: () => void;
    const pending = gate.run(() => new Promise<void>(r => { release = r; }), new AbortController().signal);
    await Promise.resolve();
    const queued = gate.run(async () => {}, new AbortController().signal);
    await expect(gate.run(async () => {}, new AbortController().signal)).rejects.toThrow('schedule_queue_full');
    release(); await Promise.all([pending, queued]);
  });
  it('cancels a queued query promptly, without executing it', async () => {
    const gate = new JsonQueryGate(0);
    let release!: () => void;
    const pending = gate.run(() => new Promise<void>(r => { release = r; }), new AbortController().signal);
    await Promise.resolve();
    const controller = new AbortController();
    const query = jest.fn();
    const queued = gate.run(query, controller.signal);
    controller.abort();
    await expect(queued).rejects.toThrow('schedule_query_aborted');
    expect(query).not.toHaveBeenCalled();
    release(); await pending;
  });
  it('latches upstream rejection and cancels the remaining batch', async () => {
    const gate = new JsonQueryGate(0);
    const signal = new AbortController().signal;
    const first = gate.run(async () => { throw new ScheduleError('http_failure', 'schedule_upstream_rejected'); }, signal);
    const query = jest.fn();
    const queued = gate.run(query, signal);
    await expect(first).rejects.toThrow('http_failure');
    await expect(queued).rejects.toThrow('schedule_batch_rejected');
    await expect(gate.run(query, signal)).rejects.toThrow('schedule_batch_rejected');
    expect(query).not.toHaveBeenCalled();
  });
});
