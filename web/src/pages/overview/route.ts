import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'overview',
  icon: 'sun',
  en: 'Briefing',
  order: 10,
  hotkey: '⌘1',
  plugin: 'daily_brief',
  component: lazyRouteComponent(() => import('./Gate'), 'OverviewGate'),
};
