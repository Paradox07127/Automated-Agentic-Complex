import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import type { Fact } from '../../domain';
import type { WireTraceTurn } from '../../domain/wire';

/** The shell takes a path of at most 2048 bytes. */
const TURNS_A_READ = 40;

/** The turns of `ids` whose trace settled completed. */
export function useSettledTurns(ids: readonly string[]) {
  return useQuery({
    queryKey: ['chat-settled', ids],
    queryFn: async () => {
      const reads: Array<Promise<{ turns: WireTraceTurn[] }>> = [];
      for (let i = 0; i < ids.length; i += TURNS_A_READ) {
        reads.push(get(`/trace/turns?${new URLSearchParams(ids.slice(i, i + TURNS_A_READ).map((id) => ['turn_id', id])).toString()}`));
      }
      return new Set((await Promise.all(reads)).flatMap((r) => r.turns).filter((r) => r.turn_state === 'completed').map((r) => r.turn_id));
    },
    enabled: ids.length > 0,
    staleTime: 30_000,
    // A new empty reply leaves the ones already shown on screen while it is read.
    placeholderData: keepPreviousData,
  });
}

export type TiMem = Pick<Fact, 'id' | 'text'>;
