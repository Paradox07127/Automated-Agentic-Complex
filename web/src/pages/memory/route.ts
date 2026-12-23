import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'memory',
  icon: 'data',
  en: 'Memory',
  order: 30,
  hotkey: '⌘3',
  pluginsAny: ['light_ai', 'daily_brief', 'screen_awareness'],
  component: lazyRouteComponent(() => import('./Page'), 'MemoryPage'),
};
