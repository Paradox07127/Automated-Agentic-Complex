import { useMemo } from 'react';
import { useRouterState } from '@tanstack/react-router';

/** Global URL state shared by every page: `?still=1&theme=light`; the app has none. */
export interface DemoFlags {
  still: boolean;
  /** Only an explicit `theme=`; null follows the system appearance. */
  theme: 'dark' | 'light' | null;
}

function parseDemo(search: string): DemoFlags {
  const q = new URLSearchParams(import.meta.env.MODE === 'app' ? '' : search);
  const theme = q.get('theme');
  return {
    still: q.get('still') === '1',
    theme: theme === 'light' || theme === 'dark' ? theme : null,
  };
}

export function useDemo(): DemoFlags {
  const search = useRouterState({ select: (s) => s.location.searchStr });
  return useMemo(() => parseDemo(search), [search]);
}
