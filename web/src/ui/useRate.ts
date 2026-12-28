import { useEffect, useRef, useState } from 'react';

const MB = 1024 ** 2;

/** The changes of `done` a rate is taken over: the updater reports only every 5%. */
const RATE_CHANGES = 5;

/** Bytes a second over the last changes of `done`, falling while none comes; null before the second one. */
export function useRate(done: number | null): number | null {
  const changes = useRef<{ at: number; done: number }[]>([]);
  const [, tick] = useState(0);
  const running = done !== null;
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [running]);
  useEffect(() => {
    if (done === null) return;
    changes.current = [...changes.current, { at: Date.now(), done }].slice(-RATE_CHANGES);
  }, [done]);
  const first = changes.current[0], last = changes.current.at(-1);
  if (!first || !last || last.done <= first.done) return null;
  return (last.done - first.done) / ((Date.now() - first.at) / 1000);
}

export const rateText = (rate: number) => (rate < MB ? `${Math.round(rate / 1024)} KB/s` : `${(rate / MB).toFixed(1)} MB/s`);
