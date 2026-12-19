import { useEffect, useState } from 'react';

type ThemeName = 'dark' | 'light';

const SYSTEM_LIGHT = '(prefers-color-scheme: light)';

/** Sets data-theme before the first render; without it a light system paints one frame of the dark :root tokens. */
export function applyInitialTheme() {
  const q = new URLSearchParams(location.hash.split('?')[1] ?? location.search);
  const param = q.get('theme') ?? new URLSearchParams(location.search).get('theme');
  document.documentElement.dataset.theme = param === 'light' || param === 'dark' ? param : window.matchMedia(SYSTEM_LIGHT).matches ? 'light' : 'dark';
}

/**
 * `<html data-theme>` for main and stack: URL `theme=light|dark` wins (screenshots), else the system appearance,
 * followed while open. Returns the theme it set.
 */
export function useSystemTheme(param: string | null): ThemeName {
  const [now, setNow] = useState<ThemeName>(() => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'));
  useEffect(() => {
    const set = (t: ThemeName) => {
      document.documentElement.dataset.theme = t;
      setNow(t);
    };
    if (param === 'light' || param === 'dark') {
      set(param);
      return;
    }
    const mq = window.matchMedia(SYSTEM_LIGHT);
    const follow = () => set(mq.matches ? 'light' : 'dark');
    follow();
    mq.addEventListener('change', follow);
    return () => mq.removeEventListener('change', follow);
  }, [param]);
  return now;
}
