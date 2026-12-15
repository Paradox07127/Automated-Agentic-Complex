import { lazyRouteComponent } from '@tanstack/react-router';
import type { PageRoute } from '../../shell/types';

export const route: PageRoute = {
  id: 'home',
  path: '/home',
  title: '主页',
  icon: 'grid',
  en: 'Home',
  order: 5,
  group: 'primary',
  hotkey: '⌘0',
  scene: 'default',
  // At the fit's lower bound the face's plate ends 866 px in and her shoulders stand at about 0.68 of the width: below 1280 px it covers her head and torso.
  sceneMinWidth: 1280,
  component: lazyRouteComponent(() => import('./Page'), 'HomePage'),
};
