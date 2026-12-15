import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'chat',
  path: '/chat',
  title: '对话',
  icon: 'send',
  en: 'Chat',
  order: 20,
  group: 'primary',
  hotkey: '⌘2',
  pluginsAny: ['light_ai', 'harness_bridge'],
  scene: 'talk',
  component: lazyRouteComponent(() => import('./Gate'), 'ChatGate'),
};
