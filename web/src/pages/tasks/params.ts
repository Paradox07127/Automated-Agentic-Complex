import { bareWorkId } from '../../domain/ids';

/** 进行中 / 会话 / 定时 / 已完成. */
export type TasksTab = 'run' | 'sessions' | 'sched' | 'done';

/** Page URL state. */
export interface TasksParams {
  tab: TasksTab | null;
  /** Work, open item, coding session or schedule id; picks its tab when `tab` is absent. */
  sel: string | null;
}

const TABS: readonly string[] = ['run', 'sessions', 'sched', 'done'];

export function parseTasksParams(search: string): TasksParams {
  const q = new URLSearchParams(search);
  const tab = q.get('tab') ?? '';
  return {
    tab: TABS.includes(tab) ? (tab as TasksTab) : null,
    sel: q.has('sel') ? bareWorkId(q.get('sel')!) : null,
  };
}
