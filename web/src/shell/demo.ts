import { isStill } from '../ui/still';
import { usePageParams } from './feedback';

/** Global URL state shared by every page: `?still=1&theme=light`; the app has none. */
interface DemoFlags {
  still: boolean;
  /** Only an explicit `theme=`; null follows the system appearance. */
  theme: 'dark' | 'light' | null;
}

export function useDemo(): DemoFlags {
  const q = usePageParams();
  if (import.meta.env.MODE === 'app') return { still: false, theme: null };
  const theme = q.get('theme');
  return { still: isStill(q), theme: theme === 'light' || theme === 'dark' ? theme : null };
}
