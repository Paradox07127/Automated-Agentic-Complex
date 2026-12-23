import { get } from '../../bridge/agentd';
import type { AgentSnapshotResponse } from '../../bridge/agentd-routes.generated';
import { appNow } from '../../bridge/clock';
import { fromApproval, fromDelivery, fromInteraction, reviewsOf, secToMs, taskList, type Delivery, type PendingItem, type Task } from '../../domain';

export interface Reminder {
  title: string;
  due_at: number;
}

export interface OverviewSnapshot {
  /** Clock when `/agent/snapshot` was read; approval countdowns count from it. */
  now: number;
  pending: PendingItem[];
  tasks: Task[];
  deliveries: Delivery[];
  reminders: Reminder[];
}

export interface SnapshotRead {
  now: number;
  wire: AgentSnapshotResponse;
}

export async function readSnapshot(): Promise<SnapshotRead> {
  const now = appNow();
  const wire = await get<AgentSnapshotResponse>('/agent/snapshot');
  return { now, wire };
}

export function overviewOf(read: SnapshotRead | undefined): OverviewSnapshot {
  const now = read?.now ?? appNow();
  const s = read?.wire;
  const tasks = taskList(s?.personal_tasks?.tasks ?? [], s?.tasks?.tasks ?? [], [], []);
  return {
    now,
    pending: [
      ...(s?.interactions?.requests ?? []).map((q) => fromInteraction(q, now)),
      ...(s?.approvals?.approvals ?? []).map((a) => fromApproval(a, now)),
      ...reviewsOf(tasks),
    ],
    tasks,
    deliveries: (s?.deliveries?.deliveries ?? []).map(fromDelivery),
    reminders: (s?.commitments?.commitments ?? []).flatMap((c) => (c.due_at !== null && c.state === 'armed' ? [{ title: c.text, due_at: secToMs(c.due_at) }] : [])),
  };
}
