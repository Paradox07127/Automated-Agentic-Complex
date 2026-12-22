import type { ComponentType } from 'react';
import * as charts from '../../../src/charts';
import * as ui from '../../../src/ui';
import * as game from '../../../src/ui/game';

// Each component `<Name>` has its `<Name>Demos` in `<Name>.demos.tsx` beside it; the catalog pairs them by name, so new components
// need no registration.

export interface CatalogDemo {
  name: string;
  props: Record<string, unknown>;
}

export interface CatalogEntry {
  name: string;
  /** `ui`, `ui/game`, `charts` or `features/<dir>`. */
  group: string;
  component: ComponentType<Record<string, unknown>>;
  demos: CatalogDemo[];
}

function collect(group: string, mod: Record<string, unknown>): CatalogEntry[] {
  return Object.keys(mod)
    .filter((k) => k.endsWith('Demos'))
    .sort()
    .flatMap((k) => {
      const name = k.slice(0, -'Demos'.length);
      const component = mod[name];
      const demos = mod[k];
      // forwardRef and memo components are objects.
      const isComponent = typeof component === 'function' || (typeof component === 'object' && component !== null && '$$typeof' in component);
      if (!isComponent || !Array.isArray(demos)) return [];
      return [{ name, group, component: component as CatalogEntry['component'], demos: demos as CatalogDemo[] }];
    });
}

const featureModules = import.meta.glob<Record<string, unknown>>('../../../src/features/*/index.ts', { eager: true });
// Feature demos that need mock data sit in `X.demos.tsx`, outside the barrels; they pair with the barrel's components.
const featureDemoModules = import.meta.glob<Record<string, unknown>>('../../../src/features/*/*.demos.tsx', { eager: true });

const dirOf = (path: string) => path.split('/').at(-2) ?? '';

function featureModule(path: string): Record<string, unknown> {
  const demos = Object.keys(featureDemoModules).filter((p) => dirOf(p) === dirOf(path));
  return Object.assign({}, featureModules[path], ...demos.map((p) => featureDemoModules[p]));
}

// Demos in `X.demos.tsx` beside ui, game and chart components pair with their barrel's components, as feature demos do.
const uiDemoModules = import.meta.glob<Record<string, unknown>>(['../../../src/ui/*.demos.tsx', '../../../src/ui/fx/*.demos.tsx', '../../../src/ui/canvas/*.demos.tsx'], { eager: true });
const gameDemoModules = import.meta.glob<Record<string, unknown>>('../../../src/ui/game/*.demos.tsx', { eager: true });
const chartDemoModules = import.meta.glob<Record<string, unknown>>('../../../src/charts/*.demos.tsx', { eager: true });

const withDemos = (barrel: Record<string, unknown>, demos: Record<string, Record<string, unknown>>) =>
  Object.assign({}, barrel, ...Object.values(demos));

// The character area's game pieces list with the base components, under their own group.
export const uiCatalog: CatalogEntry[] = [...collect('ui', withDemos(ui, uiDemoModules)), ...collect('ui/game', withDemos(game, gameDemoModules))];

export const featureCatalog: CatalogEntry[] = Object.keys(featureModules)
  .sort()
  .flatMap((path) => collect(`features/${dirOf(path)}`, featureModule(path)));

export const chartCatalog: CatalogEntry[] = collect('charts', withDemos(charts, chartDemoModules));
