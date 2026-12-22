import { expect, it } from 'vitest';
import { uiCatalog } from '../fixtures/catalog/catalog';

const gameDemoModules = import.meta.glob<Record<string, unknown>>('../../src/ui/game/*.demos.tsx', { eager: true });

it('lists every game part that has demos, so the specs that walk the catalog reach it', () => {
  const withDemos = Object.values(gameDemoModules)
    .flatMap((m) => Object.keys(m))
    .filter((k) => k.endsWith('Demos'))
    .map((k) => k.slice(0, -'Demos'.length));
  const listed = new Set(uiCatalog.filter((e) => e.group === 'ui/game').map((e) => e.name));
  expect(withDemos.filter((n) => !listed.has(n))).toEqual([]);
});
