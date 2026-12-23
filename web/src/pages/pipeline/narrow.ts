import { useCallback, useSyncExternalStore } from 'react';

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

export const useNarrow = (): boolean => useMaxWidth(1099);
