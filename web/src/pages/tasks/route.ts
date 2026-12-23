import { lazyRouteComponent } from '@tanstack/react-router';
import { pageRoute } from '../../shell/types';

export const route = pageRoute('tasks', lazyRouteComponent(() => import('./Gate'), 'TasksGate'));
