import type { QueryClient } from '@tanstack/react-query';
import type { Unsubscribe } from '../bridge/protocol';
import type { RuntimeSnapshot } from '../bridge/runtimeSnapshot';
import { CODING_KEYS, resetRecap } from './accessReset';
import { DESK_TOPICS } from './conversations';
import { DIAG_STATE_KEY } from './diag';
import { reread } from './queryClient';
import { ROSTER_KEY } from './roster';

/** What a switch changes: the roster's active one and her appearances, her actions, history, imported motions and the dances she cannot do, and what she does. */
const PER_CHARACTER = [ROSTER_KEY, ['character', 'motions'], ['character', 'history'], ['character', 'importedMotions'], ['mmd', 'list'], DIAG_STATE_KEY];

/**
 * Each time the host's character changes, re-reads what the pages read of her. A switch from the tray, the desktop or the API happens with no page open on it.
 * It waits for the push that ends the switch: by then agentd has taken her, and the roster reads her as active.
 */
export function rereadOnCharacterSwitch(client: QueryClient, onRuntime: (cb: (s: RuntimeSnapshot) => void) => Unsubscribe): Unsubscribe {
  // The character of the last push outside a switch (null: an empty library); a switch's first pushes still carry the one it leaves.
  let last: string | null | undefined, look: string | null | undefined;
  let wasSwitching = false;
  return onRuntime((s) => {
    const { current, switching } = s.character;
    if (last === undefined) [last, look] = [current, s.avatar.appearance];
    const ended = wasSwitching && !switching;
    wasSwitching = switching;
    // A switch that fell back to the one it left: the roster now marks the one the renderer did not load.
    if (ended && current === last) void reread(client, { queryKey: ROSTER_KEY });
    if (switching) return;
    const relooked = s.avatar.appearance !== look;
    look = s.avatar.appearance;
    if (current === last) {
      // Another look can be another model, with other motions and dances.
      if (relooked) for (const queryKey of [['character', 'motions'], ['mmd', 'list']]) void reread(client, { queryKey });
      return;
    }
    last = current;
    // A failed or slow read must not leave the previous character's topics or observations visible.
    void client.resetQueries({ queryKey: DESK_TOPICS });
    resetRecap(client);
    for (const key of CODING_KEYS) void client.resetQueries({ queryKey: [key] });
    if (current === null) return void client.resetQueries({ queryKey: ROSTER_KEY });
    for (const queryKey of PER_CHARACTER) void reread(client, { queryKey });
  });
}
