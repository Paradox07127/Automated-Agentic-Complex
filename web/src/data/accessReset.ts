import type { Query, QueryClient } from '@tanstack/react-query';
import type { SettingsChange, Unsubscribe } from '../bridge/protocol';
import { BLACKLIST_KEY } from './blacklist';
import { CONVERSATIONS_KEY } from './conversations';
import { DIAG_STATE_KEY } from './diag';
import { EPISODES_KEY } from './episodes';
import { reread } from './queryClient';
import { PENDING_KEY, TASKS_KEY } from './tasksBase';
import { SAVED_QUERY } from './settings';

export const RECAP_KEY = ['memory', 'activity'] as const;
/** 免打扰时段, which agentd keeps itself. */
export const PROACTIVE_KEY = ['settings', 'proactive'] as const;
/** 游戏日常, which agentd keeps itself. */
export const DAILIES_KEY = ['settings', 'dailies'] as const;
export const TASK_KEY = ['observe', 'task'] as const;
/** The user's own coding sessions: their list and the open one's log. */
export const CODING_KEYS = ['coding-sessions', 'coding-session'] as const;

export function resetRecap(client: QueryClient, type: 'all' | 'inactive' = 'all'): void {
  for (const queryKey of [RECAP_KEY, TASK_KEY]) void client.resetQueries({ queryKey, type });
}

/** The privacy rows: what agentd lets the pages read follows them. */
const ACCESS_SETTINGS = new Set(['wintext', 'typing', 'agent_sessions', 'shot', 'bgshot', 'keys', 'mask']);

export const isAccessChange = (ids: readonly string[]) => ids.some((id) => ACCESS_SETTINGS.has(id));

const RECORDS = new Set<unknown>(['today', 'overview', 'memory', 'observe', 'brief', EPISODES_KEY[0], BLACKLIST_KEY[0], ...CODING_KEYS]);
// Deleting observations can retract replies based on them, including their stored text and traces.
const REPLIES = new Set<unknown>([
  'trace-exact', 'trace-turn-text', 'chat-trace-rows', 'chat-settled', 'chat-run-items',
  'chat-said', 'chat-turns', CONVERSATIONS_KEY[0], 'chat-tasks', 'task-extras', TASKS_KEY[0], PENDING_KEY[0],
]);

/** Drop old records and their effects in one pass. Pausing observation by itself leaves conversations alone. */
export function dropRecordReads(client: QueryClient, reason: 'purge' | 'quiet' = 'purge'): void {
  void client.resetQueries({ predicate: ({ queryKey: [area, part] }) => {
    if (area === DIAG_STATE_KEY[0]) return part === DIAG_STATE_KEY[1] || (reason === 'purge' && part === 'turns');
    return RECORDS.has(area) || (reason === 'purge' && REPLIES.has(area));
  } });
}

/** A full wipe covers chat, tasks, granted folders and logs too. Even a partial failure may have deleted them.
 *  Remove unused reads (their keys may contain search text) and reset open ones, cancelling replies from before the wipe. */
export function dropLocalReads(client: QueryClient): void {
  const cleared = ({ queryKey: [area, kind] }: Query) => area !== 'settings' || kind === 'scopes';
  client.removeQueries({ predicate: (q) => cleared(q) && q.getObserversCount() === 0 });
  void client.resetQueries({ predicate: cleared });
}

/** A change made outside the pages reads the saved values again; one of a privacy row also drops the records read under the old one. */
export const followSettings = (client: QueryClient, onChange: (cb: (c: SettingsChange) => void) => Unsubscribe): Unsubscribe =>
  onChange(({ ids }) => {
    for (const queryKey of [SAVED_QUERY.queryKey, ['settings', 'services']]) void reread(client, { queryKey });
    if (ids.some((id) => id.startsWith('quiet_'))) void reread(client, { queryKey: PROACTIVE_KEY });
    if (ids.includes('dailies')) void reread(client, { queryKey: DAILIES_KEY, exact: true });
    if (isAccessChange(ids)) dropRecordReads(client);
    else if (ids.includes('plugins.screen_awareness')) resetRecap(client, 'inactive');
  });
