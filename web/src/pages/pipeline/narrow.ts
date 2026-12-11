import { useCallback, useSyncExternalStore } from 'react';

const mq = (query: string) => (typeof window.matchMedia === 'function' ? window.matchMedia(query) : null);

/** Whether the window is at most `px` wide. */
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

/** Below 1100 px the station cards and the readouts take their compact form. */
export const useNarrow = (): boolean => useMaxWidth(1099);
