// Older mobile Chromium (<116) lacks AbortSignal.any and (<103) AbortSignal.timeout.
// Calling them unconditionally throws before fetch leaves the browser.

export function timeoutAbortSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('The operation timed out', 'TimeoutError')), ms);
  (timer as { unref?: () => void }).unref?.();
  return controller.signal;
}

export function anyAbortSignal(...signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  const finish = (reason?: unknown) => {
    for (const cleanup of cleanups) cleanup();
    cleanups.length = 0;
    controller.abort(reason);
  };
  for (const signal of signals) {
    if (signal.aborted) { finish(signal.reason); break; }
    const onAbort = () => finish(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => signal.removeEventListener('abort', onAbort));
  }
  return controller.signal;
}
