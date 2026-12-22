import type { QueryClient } from '@tanstack/react-query';
import type { Unsubscribe } from '../bridge/protocol';
import type { RuntimeSnapshot } from '../bridge/runtimeSnapshot';
import { ROSTER_KEY } from './roster';

/** What a switch changes: the roster's active one and her appearances, her actions, state, state log and imported motions. */
export const PER_CHARACTER = [ROSTER_KEY, ['character', 'motions'], ['character', 'state'], ['character', 'history'], ['character', 'importedMotions']];

/**
 * Each time the host's character changes, re-reads what the pages read of her: her own data and the overview's role
 * (her name and head on the home card). A switch from the tray, the desktop or the API happens with no page open on it.
 * It waits for the push that ends the switch: by then agentd has taken her, and the roster reads her as active.
 */
export function rereadOnCharacterSwitch(client: QueryClient, onRuntime: (cb: (s: RuntimeSnapshot) => void) => Unsubscribe): Unsubscribe {
  // The character of the last push outside a switch (null: an empty library); a switch's first pushes still carry the one it leaves.
  let last: string | null | undefined;
  let wasSwitching = false;
  return onRuntime((s) => {
    const { current, switching } = s.character;
    if (last === undefined) last = current;
    const ended = wasSwitching && !switching;
    wasSwitching = switching;
    // A switch that fell back to the one it left: the roster now marks the one the renderer did not load.
    if (ended && current === last) void client.invalidateQueries({ queryKey: ROSTER_KEY });
    if (switching || current === last) return;
    last = current;
    if (current === null) return;
    // A read still out with no data yet would be joined, not redone: cancel it first so it is read after the switch.
    const role = { predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey[0] === 'overview' && q.queryKey[2] === 'role' };
    for (const filters of [...PER_CHARACTER.map((queryKey) => ({ queryKey })), role]) void client.cancelQueries(filters).then(() => client.invalidateQueries(filters));
  });
}
