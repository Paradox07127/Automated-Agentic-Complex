import { useCallback, useEffect, useRef, useState } from 'react';

/** How long a dragged slider or a stepped number rests before it is stored, in ms. */
export const SETTLE_MS = 400;

interface Store<T, R> {
  put: (next: T) => Promise<R>;
  saved: (answer: R) => void;
  failed: (e: unknown, sent: T) => void;
}

/** Settings stored as they change: `cur` shows a change at once, and it is sent after `wait` ms ('blur': on flush), or when the pane closes. */
export function useAutosave<S extends object | undefined, R>(stored: S, store: Store<NonNullable<S>, R>) {
  type T = NonNullable<S>;
  const [draft, setDraft] = useState<T | null>(null);
  const latest = useRef(store);
  latest.current = store;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pending = useRef<T | null>(null);
  const newest = useRef(Promise.resolve(true));

  /** Sends what still waits; resolves once the newest change is stored, to false when it was refused. */
  const flush = useCallback((): Promise<boolean> => {
    clearTimeout(timer.current);
    const next = pending.current;
    if (!next) return newest.current;
    pending.current = null;
    // Each request carries every value, so only the newest one's answer counts.
    const settle = (ok: boolean, tell: () => void) => {
      if (newest.current !== sent) return ok;
      newest.current = Promise.resolve(true);
      setDraft((d) => (d === next ? null : d));
      tell();
      return ok;
    };
    const sent: Promise<boolean> = latest.current.put(next).then(
      (answer) => settle(true, () => latest.current.saved(answer)),
      (e: unknown) => settle(false, () => latest.current.failed(e, next)),
    );
    newest.current = sent;
    return sent;
  }, []);
  useEffect(() => () => void flush(), [flush]);

  const cur: S | T = draft ?? stored;
  const set = (patch: Partial<T>, wait: number | 'blur' = 0) => {
    const next = { ...cur, ...patch } as T;
    setDraft(next);
    clearTimeout(timer.current);
    pending.current = next;
    if (wait === 0) void flush();
    else if (wait !== 'blur') timer.current = setTimeout(() => void flush(), wait);
  };
  return { cur, set, flush };
}
