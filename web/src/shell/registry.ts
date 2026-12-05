import { useMemo } from 'react';
import { useDevMode } from './devMode';
import type { Demo, PageRoute } from './types';

// Pages register themselves: adding src/pages/<id>/route.ts is enough, no shared file to edit.
const pages = import.meta.glob<{ route: PageRoute }>('../pages/*/route.ts', { eager: true });
// URL presets of the pages; the shipped app (`vite build --mode app`) has none: MODE is replaced at build time so the branch is removed.
const presets = import.meta.env.MODE !== 'app' ? import.meta.glob<{ demos: Demo[] }>('../pages/*/demos.ts', { eager: true }) : {};

export const pageRoutes: Array<PageRoute & { demos: Demo[] }> = Object.values(pages)
  .map((m) => ({ ...m.route, demos: presets[`../pages/${m.route.id}/demos.ts`]?.demos ?? [] }))
  .sort((a, b) => a.order - b.order);

export function findRoute(pathname: string): PageRoute | undefined {
  return pageRoutes.find((r) => r.path === pathname);
}

/** The pages the menus, ⌘K and the hotkeys offer: every page, devOnly pages only in 开发者模式; a page whose plug-in is off is listed and opens 已关闭. */
export function visibleRoutes(devMode: boolean): Array<PageRoute & { demos: Demo[] }> {
  return pageRoutes.filter((r) => !r.devOnly || devMode);
}

export function useVisibleRoutes(): Array<PageRoute & { demos: Demo[] }> {
  const devMode = useDevMode();
  return useMemo(() => visibleRoutes(devMode), [devMode]);
}
