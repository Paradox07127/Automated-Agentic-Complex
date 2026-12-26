// A due reminder's 延后 and 完成, as the desktop card sends them.
import type { TimedEntryResponse } from '../bridge/agentd-routes.generated';
import { AgentdCallError, post, seg } from '../bridge/agentd';

/** The reminder's new time in unix seconds. */
export const snoozeReminder = ([id, revision]: [string, number], minutes: number): Promise<number> =>
  post<TimedEntryResponse>(`/timed/${seg(id)}/snooze`, { revision, minutes }).then((r) => r.entry.at!);

/** One deleted meanwhile is done too. */
export const completeReminder = ([id, revision]: [string, number]): Promise<void> =>
  post(`/timed/${seg(id)}/complete`, { revision }).then(
    () => undefined,
    (e: unknown) => {
      if (!(e instanceof AgentdCallError && e.code === 'unknown_timed')) throw e;
    },
  );
