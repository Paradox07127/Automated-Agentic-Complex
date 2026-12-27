import { useCallback, useSyncExternalStore } from 'react';

const mq = (query: string) => (typeof window.matchMedia === 'function' ? window.matchMedia(query) : null);

export const useMaxWidth = (px: number): boolean => useMedia(`(max-width: ${px}px)`);

export function useMedia(query: string): boolean {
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
