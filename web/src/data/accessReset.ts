import type { QueryClient } from '@tanstack/react-query';
import type { SettingsChange, Unsubscribe } from '../bridge/protocol';
import { BLACKLIST_KEY } from './blacklist';
import { DIAG_STATE_KEY } from './diag';
import { EPISODES_KEY } from './episodes';

/** The privacy rows, and the menu's pause and exclude: what agentd lets the pages read follows them. */
const ACCESS_SETTINGS = new Set(['wintext', 'grain', 'web', 'typing', 'actions', 'agent_sessions', 'shot', 'bgshot', 'keys', 'mask', 'pause', 'exclude']);

/** Whether a settings change with these row ids changes what agentd lets the pages read. */
export const isAccessChange = (ids: readonly string[]) => ids.some((id) => ACCESS_SETTINGS.has(id));

/** Drops every cached read of what agentd recorded or lets the pages see; open pages read again. */
export function dropRecordReads(client: QueryClient): void {
  for (const queryKey of [['today'], ['overview'], ['memory'], ['observe'], ['brief'], ['pipeline'], ['cmd-palette'], EPISODES_KEY, BLACKLIST_KEY, DIAG_STATE_KEY]) void client.resetQueries({ queryKey });
}

/** Once a consent or privacy setting changes, drops every cached read agentd filters by it. */
export function resetOnAccessChange(client: QueryClient, onChange: (cb: (c: SettingsChange) => void) => Unsubscribe): Unsubscribe {
  return onChange(({ ids }) => {
    if (isAccessChange(ids)) dropRecordReads(client);
  });
}
