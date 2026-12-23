import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'chat',
  icon: 'send',
  en: 'Chat',
  order: 20,
  hotkey: '⌘2',
  pluginsAny: ['light_ai', 'harness_bridge'],
  component: lazyRouteComponent(() => import('./Gate'), 'ChatGate'),
};
