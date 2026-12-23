import { useQuery } from '@tanstack/react-query';
import { AgentdCallError, get } from '../bridge/agentd';
import { fromCharacterState, type CharacterState, type WireCharacterState } from '../domain';

/** The one cache entry for `GET /character/state`. */
export const CHARACTER_STATE_KEY = ['character', 'state'] as const;

/** agentd has no state yet, or no character. */
const noState = (e: unknown) => e instanceof AgentdCallError &&
  ((e.status === 503 && e.code === 'no_state') || (e.status === 409 && e.code === 'no_character'));

async function readState(): Promise<CharacterState | null> {
  try {
    return fromCharacterState(await get<WireCharacterState>('/character/state'));
  } catch (e) {
    if (noState(e)) return null;
    throw e;
  }
}

/** Her state; null while agentd has none. */
export const useCharacterState = (opts: { enabled?: boolean; refetchInterval?: number } = {}) => useQuery({ ...opts, queryKey: CHARACTER_STATE_KEY, queryFn: readState });
