import type { ActiveRun, Task } from '../../domain';
import type { ChatTasks } from './useChatData';

/** The topic's role task whose run goes now, a foreground one first: 停止 asks before it stops that run, and a side reply names it. */
export function frontTask(data: ChatTasks | undefined, conv: string | null): { task: Task | null; run: ActiveRun | null } {
  const base = data?.base;
  if (!base) return { task: null, run: null };
  const mine = base.tasks.filter((t) => t.conversation_id != null && t.conversation_id === conv && t.source === 'role' && base.activeRuns[t.id]);
  const task = mine.find((t) => !t.run_id?.startsWith('bg-')) ?? mine[0] ?? null;
  return { task, run: task ? (base.activeRuns[task.id] ?? null) : null };
}
