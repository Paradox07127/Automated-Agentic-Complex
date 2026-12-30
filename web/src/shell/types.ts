import type { RouteComponent } from '@tanstack/react-router';
import { PAGES, type Page, type RouteId } from '../../../protocol/ui-bridge/pages.mts';
import type { gameClips } from '../design/gameClips.generated';
import type { IconName } from '../ui/Icon';

/** What every `src/pages/<id>/route.ts` exports as `route`. */
export interface PageRoute extends Page<IconName, keyof typeof gameClips> {
  /** Equals the directory name; the page's route is `/<id>`. */
  id: RouteId;
  /** Lazy (`lazyRouteComponent`), so each page's code loads on first visit. */
  component: RouteComponent;
}

export const pageRoute = (id: RouteId, component: RouteComponent): PageRoute => ({ id, ...PAGES[id], component });
