import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'character',
  icon: 'user',
  en: 'Character',
  order: 15,
  hotkey: '⌘4',
  component: lazyRouteComponent(() => import('./Page'), 'CharacterPage'),
};
