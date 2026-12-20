/** Resolves after `ms`, or at once when `signal` aborts; leaves no listener on `signal` either way. */
export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    signal?.removeEventListener('abort', done);
    resolve();
  }
  signal?.addEventListener('abort', done);
});

/** Runs `fire` after `seconds`; returns its cancel. */
export const afterSeconds = (seconds: number, fire: () => void): (() => void) => {
  const timer = setTimeout(fire, seconds * 1000);
  return () => clearTimeout(timer);
};

/** Runs `fn` every `ms`; returns its cancel. */
export const every = (ms: number, fn: () => void): (() => void) => {
  const timer = setInterval(fn, ms);
  return () => clearInterval(timer);
};
