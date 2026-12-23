import type { NavTarget } from './nav';
import type { PluginState } from './plugins';
import { pluginBlock } from './switches';

/** A jump into work: one pending item's detail, the pending list, the background jobs, the reminders. */
type WorkIntent = { kind: 'item'; id: string } | { kind: 'pending' } | { kind: 'jobs' } | { kind: 'reminders' };

/** Where a work jump lands with these plug-ins running: 每日简报, else the tasks page, else the switch that would show it. */
export function resolveWorkRoute(plugins: PluginState, intent: WorkIntent): NavTarget {
  if (intent.kind === 'reminders' && plugins.personal_agent) return { page: 'tasks', tab: 'sched' };
  const brief = pluginBlock('daily_brief', plugins);
  if (!brief) {
    if (intent.kind === 'item') return { page: 'overview', sel: intent.id, focus: `item-${intent.id}` };
    return intent.kind === 'jobs' ? { page: 'overview' } : { page: 'overview', focus: intent.kind };
  }
  // The tasks page, open for 派发任务与定时任务 or 智能体会话, selects a pending item by its id on 进行中.
  if (intent.kind === 'reminders') return brief.to;
  const agent = pluginBlock('personal_agent', plugins);
  if (!agent || plugins.coding_sessions) return intent.kind === 'item' ? { page: 'tasks', tab: 'run', sel: intent.id } : { page: 'tasks' };
  return intent.kind === 'jobs' ? agent.to : brief.to;
}
