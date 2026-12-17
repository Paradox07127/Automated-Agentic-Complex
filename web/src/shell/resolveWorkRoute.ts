import type { NavTarget } from './nav';
import type { PluginState } from './plugins';
import { pluginBlock } from './switches';

/** A jump into work: one pending item's detail, the pending list, the background jobs, the reminders. */
export type WorkIntent = { kind: 'item'; id: string } | { kind: 'pending' } | { kind: 'jobs' } | { kind: 'reminders' };

/** Where a work jump lands with these plug-ins running: 每日简报, else the tasks page, else the switch that would show it. */
export function resolveWorkRoute(plugins: PluginState, intent: WorkIntent): NavTarget {
  const brief = pluginBlock('daily_brief', plugins);
  if (!brief) {
    if (intent.kind === 'item') return { page: 'overview', sel: intent.id, focus: `item-${intent.id}` };
    return intent.kind === 'jobs' ? { page: 'overview' } : { page: 'overview', focus: intent.kind };
  }
  // Only 每日简报 lists reminders; the tasks page takes task ids, not a pending item's, and opens for 派发任务与定时任务 or 智能体会话.
  if (intent.kind === 'reminders') return brief.to;
  const agent = pluginBlock('personal_agent', plugins);
  if (!agent || plugins.coding_sessions) return { page: 'tasks' };
  return intent.kind === 'jobs' ? agent.to : brief.to;
}
