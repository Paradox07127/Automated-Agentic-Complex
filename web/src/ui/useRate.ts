import { useEffect, useRef, useState } from 'react';
import { whileShown } from './whileShown';

/** The changes of `done` a rate is taken over: the updater reports only every 5%. */
const RATE_CHANGES = 5;

/** Bytes a second over the last changes of `done`, falling while none comes; null before the second one. */
export function useRate(done: number | null): number | null {
  const changes = useRef<{ at: number; done: number }[]>([]);
  const [, tick] = useState(0);
  const running = done !== null;
  useEffect(() => {
    if (!running) return;
    return whileShown(() => tick((n) => n + 1), 1000);
  }, [running]);
  const at = performance.now(), last = changes.current.at(-1);
  // Another attempt: what is on disk already is no speed.
  if (done === null || (last && done < last.done)) changes.current = [];
  if (done !== null && changes.current.at(-1)?.done !== done) changes.current = [...changes.current, { at, done }].slice(-RATE_CHANGES);
  const first = changes.current[0];
  if (done === null || !first || done <= first.done || at <= first.at) return null;
  return (done - first.done) / ((at - first.at) / 1000);
}

export const rateText = (rate: number) => (rate < 1e6 ? `${Math.round(rate / 1e3)} KB/s` : `${(rate / 1e6).toFixed(1)} MB/s`);
