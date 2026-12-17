import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'features',
  path: '/features',
  title: '功能',
  icon: 'hand',
  en: 'Features',
  order: 75,
  group: 'secondary',
  hotkey: '⌘6',
  component: lazyRouteComponent(() => import('./Page'), 'FeaturesPage'),
};
