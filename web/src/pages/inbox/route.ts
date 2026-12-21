import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'inbox',
  path: '/inbox',
  title: '信箱',
  icon: 'mail',
  en: 'Mailbox',
  order: 78,
  group: 'secondary',
  component: lazyRouteComponent(() => import('./Page'), 'InboxPage'),
};
