import { useEffect, useState } from 'react';
import { isStill } from './still';
import { whileShown } from './whileShown';

/**
 * Seconds left, counting down once a second from `secondsLeft`; restarts when the input changes. Null (no deadline) stays null. Hover never pauses it.
 */
export function useCountdown(secondsLeft: number | null): number | null {
  const [base, setBase] = useState(secondsLeft);
  const [left, setLeft] = useState(secondsLeft);
  if (base !== secondsLeft) {
    setBase(secondsLeft);
    setLeft(secondsLeft);
  }

  useEffect(() => {
    if (secondsLeft == null || secondsLeft <= 0 || isStill()) return;
    const started = Date.now();
    const stop = whileShown(() => {
      const next = Math.max(0, secondsLeft - Math.floor((Date.now() - started) / 1000));
      setLeft((l) => (l === next ? l : next));
      if (next === 0) stop();
    }, 1000);
    return stop;
  }, [secondsLeft]);

  return left && Math.floor(left);
}
