import type { Query, QueryClient } from '@tanstack/react-query';
import type { SettingsChange, Unsubscribe } from '../bridge/protocol';
import { BLACKLIST_KEY } from './blacklist';
import { DIAG_STATE_KEY } from './diag';
import { EPISODES_KEY } from './episodes';
import { reread } from './queryClient';
import { SAVED_QUERY } from './settings';

export const RECAP_KEY = ['memory', 'activity'] as const;
export const TASK_KEY = ['observe', 'task'] as const;

export function resetRecap(client: QueryClient, type: 'all' | 'inactive' = 'all'): void {
  for (const queryKey of [RECAP_KEY, TASK_KEY]) void client.resetQueries({ queryKey, type });
}

/** The privacy rows: what agentd lets the pages read follows them. */
const ACCESS_SETTINGS = new Set(['wintext', 'typing', 'agent_sessions', 'shot', 'bgshot', 'keys', 'mask']);

export const isAccessChange = (ids: readonly string[]) => ids.some((id) => ACCESS_SETTINGS.has(id));

/** Drops every cached read of what agentd recorded or lets the pages see; open pages read again. */
export function dropRecordReads(client: QueryClient): void {
  for (const queryKey of [['today'], ['overview'], ['memory'], ['observe'], ['brief'], EPISODES_KEY, BLACKLIST_KEY, DIAG_STATE_KEY]) void client.resetQueries({ queryKey });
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
    if (isAccessChange(ids)) dropRecordReads(client);
    else if (ids.includes('plugins.screen_awareness')) resetRecap(client, 'inactive');
  });
