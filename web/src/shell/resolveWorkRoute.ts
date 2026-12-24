import type { NavTarget } from './nav';
import type { PluginState } from './plugins';
import { pluginBlock } from './switches';

/** A jump into work: one pending item's detail, the pending list, the reminders. */
type WorkIntent = { kind: 'item'; id: string } | { kind: 'pending' } | { kind: 'reminders' };

/** Where a work jump lands with these plug-ins running: the tasks page while it is open, else the brief's page. */
export function resolveWorkRoute(plugins: PluginState, intent: WorkIntent): NavTarget {
  if (intent.kind === 'reminders') return plugins.personal_agent ? { page: 'tasks', tab: 'sched' } : { page: 'overview', focus: 'reminders' };
  // The tasks page, open for 派发任务与定时任务 or 智能体会话, selects a pending item by its id on 进行中.
  if (plugins.coding_sessions || !pluginBlock('personal_agent', plugins)) return intent.kind === 'item' ? { page: 'tasks', tab: 'run', sel: intent.id } : { page: 'tasks' };
  return intent.kind === 'item' ? { page: 'overview', sel: intent.id, focus: `item-${intent.id}` } : { page: 'overview', focus: 'pending' };
}
