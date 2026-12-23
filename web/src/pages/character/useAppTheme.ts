import { useSyncExternalStore } from 'react';

const watchTheme = (cb: () => void) => {
  const mo = new MutationObserver(cb);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => mo.disconnect();
};

export const useAppTheme = () => useSyncExternalStore(watchTheme, () => document.documentElement.dataset.theme);
