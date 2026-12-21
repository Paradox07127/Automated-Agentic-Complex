import { expect, it } from 'vitest';
import { MANUAL, manualEntry } from '../../src/features/help/manual';
import { appTarget, leads } from '../../src/features/codex/links';
import { TOURS } from '../../src/guide/tours';
import { groupOf } from '../../src/pages/settings/registry';
import { pageRoutes } from '../../src/shell/registry';

it('the bundled help entries lead to existing pages, settings, tours and related articles', () => {
  const pages = new Set(pageRoutes.map((page) => page.id));
  const tours = new Set(TOURS.filter((t) => t.kind === 'strong').map((t) => t.id));
  expect(MANUAL.length).toBeGreaterThan(0);
  for (const entry of MANUAL) {
    const { id, target, tour, related } = entry;
    expect(manualEntry(id), id).toBe(entry);
    for (const article of related) expect(manualEntry(article), id).toBeDefined();
    if (tour) expect(tours.has(tour), id).toBe(true);
    if (!target) continue;
    expect(pages.has(target.page), id).toBe(true);
    if (target.page === 'settings' && target.item) {
      const group = groupOf(target.item);
      expect(group, id).not.toBeNull();
      if (target.group) expect(group, id).toBe(target.group);
    }
  }
});

it('every app: link in the docs leads to an existing page and row', () => {
  const docs = import.meta.glob<string>('../../../docs/**/*.md', { query: '?raw', import: 'default', eager: true });
  const links = Object.entries(docs).flatMap(([file, text]) => [...text.matchAll(/\]\((app:[^)\s]+)\)/g)].map((m) => ({ file, href: m[1]! })));
  expect(links.length).toBeGreaterThan(0);
  expect(links.filter(({ href }) => !leads(appTarget(href)))).toEqual([]);
});
