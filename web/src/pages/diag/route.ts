import { lazyRouteComponent } from '@tanstack/react-router';
import { pageRoute } from '../../shell/types';

export const route = pageRoute('diag', lazyRouteComponent(() => import('./Page'), 'DiagPage'));
