import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'tasks',
  path: '/tasks',
  title: '任务',
  icon: 'clock',
  en: 'Tasks',
  order: 40,
  group: 'secondary',
  hotkey: '⌘5',
  pluginsAny: ['personal_agent', 'coding_sessions'],
  component: lazyRouteComponent(() => import('./Gate'), 'TasksGate'),
};
