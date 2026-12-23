import { lazyRouteComponent } from '@tanstack/react-router';
import { pageRoute } from '../../shell/types';

export const route = pageRoute('home', lazyRouteComponent(() => import('./Page'), 'HomePage'));
