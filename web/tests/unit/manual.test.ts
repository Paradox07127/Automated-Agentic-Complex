import { expect, it } from 'vitest';
import { MANUAL, manualEntry } from '../../src/features/help/manual';
import { appTarget } from '../../src/features/codex/links';
import { TOURS } from '../../src/guide/tours';
import { cardOf, groupOf, isGroup } from '../../src/pages/settings/registry';
import type { NavTarget } from '../../src/shell/nav';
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

/** The places inside a page an `app:` link can name; for 设置 and 功能 the settings registry has them. */
const PANES: ReadonlyArray<NavTarget & { page: 'character' }> = [{ page: 'character', pane: 'motion' }, { page: 'character', pane: 'look' }, { page: 'character', pane: 'voice' }, { page: 'character', pane: 'manage' }, { page: 'character', pane: 'mmd' }, { page: 'character', pane: 'persona' }];
const VIEWS: ReadonlyArray<NavTarget & { page: 'memory' }> = [{ page: 'memory', view: 'about' }, { page: 'memory', view: 'projects' }, { page: 'memory', view: 'activity' }];
const TASK_TABS: ReadonlyArray<NavTarget & { page: 'tasks' }> = [{ page: 'tasks', tab: 'run' }, { page: 'tasks', tab: 'sched' }, { page: 'tasks', tab: 'done' }];
const PLACES = new Set([...PANES, ...VIEWS, ...TASK_TABS].map((x) => JSON.stringify(x)));

function leads(target: NavTarget): boolean {
  if (!pageRoutes.some((r) => r.id === target.page)) return false;
  if (target.page === 'settings') return (target.group == null || isGroup(target.group)) && (target.item == null || groupOf(target.item) === target.group);
  if (target.page === 'features') return target.item == null || cardOf(target.item) != null;
  return Object.keys(target).length === 1 || PLACES.has(JSON.stringify(target));
}

it('every app: link in the docs leads to an existing page and row', () => {
  const docs = import.meta.glob<string>('../../../docs/**/*.md', { query: '?raw', import: 'default', eager: true });
  const links = Object.entries(docs).flatMap(([file, text]) => [...text.matchAll(/\]\((app:[^)\s]+)\)/g)].map((m) => ({ file, href: m[1]! })));
  expect(links.length).toBeGreaterThan(0);
  expect(links.filter(({ href }) => !leads(appTarget(href)))).toEqual([]);
});
