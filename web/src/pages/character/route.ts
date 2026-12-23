import { lazyRouteComponent } from '@tanstack/react-router';
import { pageRoute } from '../../shell/types';

export const route = pageRoute('character', lazyRouteComponent(() => import('./Page'), 'CharacterPage'));
