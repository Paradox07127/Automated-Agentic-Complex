import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'settings',
  icon: 'settings',
  en: 'Settings',
  order: 80,
  hotkey: '⌘,',
  component: lazyRouteComponent(() => import('./Page'), 'SettingsPage'),
};
