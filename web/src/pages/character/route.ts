import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'character',
  path: '/character',
  title: '角色',
  icon: 'user',
  en: 'Character',
  order: 15,
  group: 'secondary',
  hotkey: '⌘4',
  scene: 'default',
  sceneStage: true,
  component: lazyRouteComponent(() => import('./Page'), 'CharacterPage'),
};
