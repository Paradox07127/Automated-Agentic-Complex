import { useEffect, useRef, useState } from 'react';

/** `value` while it is there and, once it goes, its last value for `ms` more with `out` set, so its out animation plays. */
export function useOut<T>(value: T | null | undefined, ms: number): { shown: T | null; out: boolean } {
  const last = useRef<T | null>(null);
  const [, gone] = useState(0);
  if (value != null) last.current = value;
  const out = value == null && last.current != null;
  useEffect(() => {
    if (!out) return;
    const id = setTimeout(() => {
      last.current = null;
      gone((n) => n + 1);
    }, ms);
    return () => clearTimeout(id);
  }, [out, ms]);
  return { shown: value ?? last.current, out };
}
