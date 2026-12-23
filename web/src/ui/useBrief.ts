import { useEffect, useState } from 'react';

/** A value that goes back to null `ms` after it was last set, unless `stays` keeps it. */
export function useBrief<T>(ms: number, stays?: (value: T) => boolean) {
  const [value, set] = useState<T | null>(null);
  useEffect(() => {
    if (value == null || stays?.(value)) return;
    const timer = setTimeout(() => set(null), ms);
    return () => clearTimeout(timer);
  }, [value]);
  return [value, set] as const;
}
