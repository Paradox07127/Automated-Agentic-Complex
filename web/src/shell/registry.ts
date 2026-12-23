import { useMemo } from 'react';
import { useDevMode } from './devMode';
import type { PageRoute } from './types';

const pages = import.meta.glob<{ route: PageRoute }>('../pages/*/route.ts', { eager: true });

export const pageRoutes: PageRoute[] = Object.values(pages).map((m) => m.route).sort((a, b) => a.order - b.order);

export function findRoute(pathname: string): PageRoute | undefined {
  return pageRoutes.find((r) => `/${r.id}` === pathname);
}

/** The pages the menus, ⌘K and the hotkeys offer: every page, devOnly pages only in 开发者模式; a page whose plug-in is off is listed and opens 已关闭. */
export function visibleRoutes(devMode: boolean): PageRoute[] {
  return pageRoutes.filter((r) => !r.devOnly || devMode);
}

export function useVisibleRoutes(): PageRoute[] {
  const devMode = useDevMode();
  return useMemo(() => visibleRoutes(devMode), [devMode]);
}
