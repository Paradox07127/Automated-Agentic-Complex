import { afterEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { BUILTIN_ENTRIES } from '../../src/features/codex/data';
import { appTarget, leads } from '../../src/features/codex/links';
import { TOURS } from '../../src/guide/tours';

afterEach(() => {
  delete window.agenticComplex;
});

it('the help articles and the app: links in the docs lead to places this app has', () => {
  // An installed launch on Windows has the desktop shortcut, the one place macOS lacks.
  window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true, capabilities: { desktopShortcut: true } }), platform: 'windows' };
  const docs = import.meta.glob<string>('../../../docs/**/*.md', { query: '?raw', import: 'default', eager: true });
  const links = Object.values(docs).flatMap((text) => [...text.matchAll(/\]\((app:[^)\s]+)\)/g)].map((m) => m[1]!));
  expect([...new Set(links)].filter((href) => !leads(appTarget(href)))).toEqual([]);
  for (const { id, target, tour } of BUILTIN_ENTRIES) {
    if (target) expect(leads(target), id).toBe(true);
    if (tour) expect(TOURS.some((t) => t.id === tour && t.kind === 'strong'), id).toBe(true);
  }
});
