import { useEffect, useState } from 'react';
import { isStill } from './still';

/**
 * Seconds left, counting down once a second from `secondsLeft`; restarts when the input changes, or `since` does (a new
 * reading of the same deadline that may give the same seconds). Null (no deadline) stays null. Hover never pauses it.
 */
export function useCountdown(secondsLeft: number | null, running = true, since?: unknown): number | null {
  const [base, setBase] = useState({ secondsLeft, since });
  const [left, setLeft] = useState(secondsLeft);
  if (base.secondsLeft !== secondsLeft || base.since !== since) {
    setBase({ secondsLeft, since });
    setLeft(secondsLeft);
  }

  useEffect(() => {
    if (secondsLeft == null || secondsLeft <= 0 || !running || isStill()) return;
    const started = Date.now();
    const timer = setInterval(() => {
      const next = Math.max(0, secondsLeft - Math.floor((Date.now() - started) / 1000));
      setLeft((l) => (l === next ? l : next));
      if (next === 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [secondsLeft, running, since]);

  return left && Math.floor(left);
}
