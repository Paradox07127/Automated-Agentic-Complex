import type { NavTarget } from './nav';
import { PAGES } from '../../../protocol/ui-bridge/pages.mts';
import type { PluginState } from './plugins';
import { routeBlock } from './switches';

/** A jump into work: one pending item's detail, the pending list, the reminders. */
type WorkIntent = { kind: 'item'; id: string } | { kind: 'pending' } | { kind: 'reminders' };

/** Where a work jump lands with these plug-ins running: the reminders on the tasks page, the rest there too while it is open, else on the brief's page. */
export function resolveWorkRoute(plugins: PluginState, intent: WorkIntent): NavTarget {
  if (intent.kind === 'reminders') return { page: 'tasks', tab: 'sched' };
  // The tasks page selects a pending item by its id on 进行中.
  if (!routeBlock(PAGES.tasks, plugins)) return { page: 'tasks', tab: 'run', ...(intent.kind === 'item' && { sel: intent.id }) };
  return intent.kind === 'item' ? { page: 'overview', sel: intent.id, focus: `item-${intent.id}` } : { page: 'overview', focus: 'pending' };
}
