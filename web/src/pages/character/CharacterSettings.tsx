import { useSyncExternalStore } from 'react';

const watchTheme = (cb: () => void) => {
  const mo = new MutationObserver(cb);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => mo.disconnect();
};

/** The window's theme on `<html>`: the rows follow it like the settings page, inside the always-light training room. */
export const useAppTheme = () => useSyncExternalStore(watchTheme, () => document.documentElement.dataset.theme);
