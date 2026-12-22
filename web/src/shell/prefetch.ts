// Code the main window needs later, loaded ahead while the main thread is idle: modules load and run their top level, nothing
// renders. A load that fails is thrown again where the code is used, into that place's error boundary.
import type { PluginState } from './plugins';
import { routeOff } from './switches';
import type { PageRoute } from './types';

const idle = (): Promise<void> => new Promise((done) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(() => done()) : setTimeout(done, 0)));

/** Whether a page's chunk loads ahead: it is in the menus and its plug-in is on. */
export const prefetchable = (r: PageRoute, plugins: PluginState): boolean => r.nav !== false && routeOff(r, plugins) === undefined;

/** Loads a page's chunk without rendering it. */
export const prefetchPage = (r: PageRoute): Promise<void> => (r.component.preload?.() ?? Promise.resolve()).catch(() => undefined);

/** A load for each page but `skip`; a page whose plug-in is off when its turn comes is passed over. */
export const pageLoads = (routes: readonly PageRoute[], skip: string, plugins: () => PluginState): Array<() => Promise<void>> =>
  routes.filter((r) => r.id !== skip).map((r) => () => (prefetchable(r, plugins()) ? prefetchPage(r) : Promise.resolve()));

/** The id of an animation that plays for as long as its page shows, as a clock does: the loads do not wait for it to end. */
export const LIFELONG = 'lifelong';

/** Runs the loads one per idle moment, in order, after the clips playing now have ended. */
export async function prefetchIdle(loads: ReadonlyArray<() => Promise<unknown>>): Promise<void> {
  // jsdom has no Web Animations.
  const playing =
    document.getAnimations?.().filter((a) => a.playState === 'running' && a.id !== LIFELONG && a.effect?.getTiming().iterations !== Infinity) ?? [];
  await Promise.all(playing.map((a) => a.finished.catch(() => undefined)));
  for (const load of loads) {
    await idle();
    await load().catch(() => undefined);
  }
}
