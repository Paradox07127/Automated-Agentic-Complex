import type { NavTarget } from './nav';
import type { PluginState } from './plugins';

/** A jump into work: one pending item's detail, the pending list, the background jobs, the reminders. */
export type WorkIntent = { kind: 'item'; id: string } | { kind: 'pending' } | { kind: 'jobs' } | { kind: 'reminders' };

const BRIEF_SWITCH: NavTarget = { page: 'settings', group: 'privacy', item: 'plugins.daily_brief' };

/** Where a work jump lands with these plug-ins running: 每日简报, else the tasks page, else the switch that would show it. */
export function resolveWorkRoute(plugins: Pick<PluginState, 'daily_brief' | 'personal_agent'>, intent: WorkIntent): NavTarget {
  if (plugins.daily_brief) {
    if (intent.kind === 'item') return { page: 'overview', sel: intent.id, focus: `item-${intent.id}` };
    return intent.kind === 'jobs' ? { page: 'overview' } : { page: 'overview', focus: intent.kind };
  }
  // Only 每日简报 lists reminders; the tasks page takes task ids, not a pending item's, and only 派发任务与定时任务 opens it.
  if (intent.kind === 'reminders') return BRIEF_SWITCH;
  if (plugins.personal_agent) return { page: 'tasks' };
  return intent.kind === 'jobs' ? { page: 'settings', group: 'perm', item: 'plugins.personal_agent' } : BRIEF_SWITCH;
}
