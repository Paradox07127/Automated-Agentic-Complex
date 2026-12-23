// Code the main window needs later, loaded ahead while the main thread is idle: modules load and run their top level, nothing
// renders. A load that fails is thrown again where the code is used, into that place's error boundary.
import { LIFELONG } from '../ui/lifelong';
import { runsEnd } from '../ui/ToggleClip';
import { getPlugins } from './plugins';
import { routeOff } from './switches';
import type { PageRoute } from './types';

const idle = (): Promise<void> => new Promise((done) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(() => done()) : setTimeout(done, 0)));

/** Loads a page's chunk; a page out of the menus or whose plug-in is off is passed over. */
export const prefetchPage = async (r: PageRoute): Promise<void> => {
  if (r.nav !== false && !routeOff(r, getPlugins())) await r.component.preload?.();
};

/** Runs the loads one per idle moment, in order, after the clips playing now have ended. */
export async function prefetchIdle(loads: ReadonlyArray<() => Promise<unknown>>): Promise<void> {
  // jsdom has no Web Animations.
  const playing =
    document.getAnimations?.().filter((a) => a.playState === 'running' && a.id !== LIFELONG && a.effect?.getTiming().iterations !== Infinity) ?? [];
  await runsEnd(playing);
  for (const load of loads) {
    await idle();
    await load().catch(() => undefined);
  }
}
