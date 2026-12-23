import { lazyRouteComponent } from '@tanstack/react-router';
import { pageRoute } from '../../shell/types';

export const route = pageRoute('inbox', lazyRouteComponent(() => import('./Page'), 'InboxPage'));
