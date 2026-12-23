import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'features',
  icon: 'hand',
  en: 'Features',
  order: 75,
  hotkey: '⌘6',
  component: lazyRouteComponent(() => import('./Page'), 'FeaturesPage'),
};
