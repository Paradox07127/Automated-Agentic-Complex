import { getBridge, type AgentdConnection } from '../../bridge';
import { get } from '../../bridge/agentd';
import type { AgentSnapshotResponse } from '../../bridge/agentd-routes.generated';
import { appNow } from '../../bridge/clock';
import { readDiagState } from '../../data/diag';
import { fromApproval, fromDelivery, fromInteraction, reviewsOf, secToMs, taskList, type Delivery, type PendingItem, type Task } from '../../domain';
import { doingWord } from '../../features/character/labels';
import type { Reminder } from './briefModel';

export interface OverviewSnapshot {
  /** Clock when `/agent/snapshot` was read; approval countdowns count from it. */
  now: number;
  connection: AgentdConnection;
  pending: PendingItem[];
  tasks: Task[];
  deliveries: Delivery[];
  reminders: Reminder[];
}

export interface SnapshotRead {
  now: number;
  connection: AgentdConnection;
  wire: AgentSnapshotResponse;
}

/** `demo` and `fail` only reach the mock. */
export async function readSnapshot(demo: string | null, fail: boolean): Promise<SnapshotRead> {
  const connection = await getBridge().agentd.connection();
  const now = appNow();
  const fake = !window.agenticComplex;
  const wire = await get<AgentSnapshotResponse>(`/agent/snapshot${fake ? `?demo=${demo ?? ''}${fail ? '&fail=1' : ''}` : ''}`);
  return { now, connection, wire };
}

export interface RoleRead {
  character: { name: string | null; head: string | null };
  /** The foreground app she reads and what her body does, in words. */
  role: { app: string | null; doing: string | null } | null;
}

export async function readRole(): Promise<RoleRead> {
  const [diag, list] = await Promise.all([readDiagState().catch(() => null), getBridge().character.list().catch(() => [])]);
  const her = list.find((c) => c.active);
  return {
    character: { name: her?.name ?? null, head: her?.head ?? null },
    role: { app: diag?.context?.window?.app ?? null, doing: doingWord(diag?.behavior?.running[0]?.type ?? diag?.body?.activity) },
  };
}

export function overviewOf(read: SnapshotRead | undefined): OverviewSnapshot {
  const now = read?.now ?? appNow();
  const s = read?.wire;
  const tasks = taskList(s?.personal_tasks?.tasks ?? [], s?.tasks?.tasks ?? [], [], []);
  return {
    now,
    connection: read?.connection ?? 'connected',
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
