import { del, get, post, put, seg } from '../../bridge/agentd';
import type { AgentTasksResponse, MotionsLibraryItemResponse, MotionsLibraryPlayResponse, MotionsLibraryResponse } from '../../bridge/agentd-routes.generated';
import { explain } from '../../domain/errorText';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';
import { getPlugins } from '../../shell/plugins';
import { fromTaskRow } from '../../domain';

/** Character tasks running now among the newest 100 (`/agent/tasks`, agentd's page maximum); a switch pauses their input for a moment. None without 派发任务与定时任务. */
export async function readRunningTasks(): Promise<Array<{ title: string }>> {
  if (!getPlugins().personal_agent) return [];
  const r = await get<AgentTasksResponse>('/agent/tasks?limit=100');
  return r.tasks.map((row) => fromTaskRow(row)).filter((t) => t.status === 'running');
}

/** GET /motions/library: newest first; `recentLimit` is how many not-kept ones agentd keeps. */
export const readHerMotions = () =>
  get<MotionsLibraryResponse>('/motions/library').then((r) => ({ rows: r.motions, recentLimit: r.recent_limit }));

export const keepHerMotion = (id: string, kept: boolean) => put<MotionsLibraryItemResponse>(`/motions/library/${seg(id)}`, { kept });

export const nameHerMotion = (id: string, title: string) => put<MotionsLibraryItemResponse>(`/motions/library/${seg(id)}`, { title });

export const forgetHerMotion = (id: string) => del<void>(`/motions/library/${seg(id)}`);

export const playHerMotion = (id: string) => post<MotionsLibraryPlayResponse>(`/motions/library/${seg(id)}/play`);

const OWN = labelTable(['plugin_off', 'busy'] as const, (id) => i18next.t(`character:herMotions.reason.${id}`));

/** `e`: a rejected call, or the code a play was refused with. */
export const herMotionReason = (e: unknown): string => explain(typeof e === 'string' ? { code: e } : e, OWN).text;
