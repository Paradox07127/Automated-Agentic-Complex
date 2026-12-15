import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'play',
  path: '/play',
  title: '和角色打牌',
  icon: 'star',
  en: 'Cards with the character',
  order: 45,
  group: 'secondary',
  plugin: 'card_game',
  scene: 'play',
  component: lazyRouteComponent(() => import('./Gate'), 'PlayGate'),
};
