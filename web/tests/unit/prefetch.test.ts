// Page chunks load ahead while the main thread is idle, one after another, without the page's own: a page whose plug-in is off
// is passed over, and only the module loads.
import { afterEach, expect, it, vi } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import type { PluginState } from '../../src/shell/plugins';
import { pageLoads, prefetchIdle } from '../../src/shell/prefetch';
import type { PageRoute } from '../../src/shell/types';

afterEach(() => vi.restoreAllMocks());

const on = (off: readonly string[]): PluginState => Object.fromEntries(PLUGINS.map((p) => [p.id, !off.includes(p.id)])) as PluginState;

function page(id: string, extra: Partial<PageRoute> = {}): PageRoute {
  const component = Object.assign(() => null, { preload: vi.fn(() => Promise.resolve()) });
  return { id, path: `/${id}`, title: id, en: id, order: 0, group: 'primary', component, ...extra };
}

const preload = (r: PageRoute) => (r.component as unknown as { preload: ReturnType<typeof vi.fn> }).preload;

it('a chunk that fails to load does not stop the loads after it', async () => {
  const next = vi.fn(() => Promise.resolve());
  await expect(prefetchIdle([() => Promise.reject(new Error('chunk')), next])).resolves.toBeUndefined();
  expect(next).toHaveBeenCalledOnce();
});

it('reads the switches when each page comes up, so one turned off meanwhile is passed over', async () => {
  const routes = [page('character'), page('chat', { pluginsAny: ['light_ai', 'harness_bridge'] })];
  let plugins = on([]);
  preload(routes[0]!).mockImplementation(() => ((plugins = on(['light_ai', 'harness_bridge'])), Promise.resolve()));
  await prefetchIdle(pageLoads(routes, 'home', () => plugins));
  expect(preload(routes[0]!)).toHaveBeenCalledOnce();
  expect(preload(routes[1]!)).not.toHaveBeenCalled();
});
