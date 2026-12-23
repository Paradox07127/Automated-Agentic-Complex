import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useRouterState } from '@tanstack/react-router';

/** Page-specific URL params (`tab`, `sel`, `item` …) as strings; the router may have parsed `1` into a number. */
export function useParam(name: string): string | null {
  return useRouterState({
    select: (s) => {
      const v = (s.location.search as Record<string, unknown>)[name];
      return v == null ? null : String(v);
    },
  });
}

/** Server clock: starts at the snapshot's `now` and ticks every `stepMs` while visible unless `still`. */
export function useNow(base: number | undefined, still: boolean, stepMs = 60_000): number {
  const [now, setNow] = useState(base ?? 0);
  useEffect(() => {
    if (base == null) return;
    setNow(base);
    if (still) return;
    const t0 = Date.now();
    let id: ReturnType<typeof setInterval> | null = null;
    const sync = () => {
      if (document.hidden) {
        if (id !== null) { clearInterval(id); id = null; }
        return;
      }
      setNow(base + Date.now() - t0);
      id ??= setInterval(() => setNow(base + Date.now() - t0), stepMs);
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      if (id !== null) clearInterval(id);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [base, still, stepMs]);
  return now;
}

const mq = (query: string) => (typeof window.matchMedia === 'function' ? window.matchMedia(query) : null);

export function useMaxWidth(px: number): boolean {
  const query = `(max-width: ${px}px)`;
  const subscribe = useCallback(
    (on: () => void) => {
      const m = mq(query);
      m?.addEventListener('change', on);
      return () => m?.removeEventListener('change', on);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => mq(query)?.matches ?? false);
}
