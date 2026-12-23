import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'inbox',
  icon: 'mail',
  en: 'Mailbox',
  order: 78,
  component: lazyRouteComponent(() => import('./Page'), 'InboxPage'),
};
