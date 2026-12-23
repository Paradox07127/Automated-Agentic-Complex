import type { UseQueryResult } from '@tanstack/react-query';
import { useRef } from 'react';

/** A query's result whose first failure stays while it is read again (react-query clears it when it holds no data); another key, or a reset entry, has counted none. */
export function useKeptError<Q extends Pick<UseQueryResult, 'error' | 'data' | 'errorUpdateCount'>>(q: Q): Q {
  const last = useRef<Error | null>(null);
  if (q.error || q.data !== undefined || q.errorUpdateCount === 0) last.current = q.error;
  const kept = !q.error && last.current && { error: last.current, isError: true, isPending: false, status: 'error' };
  // A proxy, not a copy: a copy reads every field, and react-query would then redraw for each.
  return kept ? new Proxy(q, { get: (from, key) => Reflect.get(key in kept ? kept : from, key) }) : q;
}
