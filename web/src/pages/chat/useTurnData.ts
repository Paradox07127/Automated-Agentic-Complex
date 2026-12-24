import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import { useMemory, type MemoryView } from '../../data/memory';
import type { Fact, FactUse } from '../../domain';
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

type TurnFact = TiMem & { uses: ReadonlyArray<Pick<FactUse, 'line_id' | 'how'>> };

function byTurn(facts: readonly TurnFact[]): Map<string, TiMem[]> {
  const by = new Map<string, Set<TiMem>>();
  for (const f of facts)
    for (const u of f.uses) if (u.how === 'injected') by.set(u.line_id, (by.get(u.line_id) ?? new Set()).add(f));
  return new Map([...by].map(([turn, mems]) => [turn, [...mems]]));
}

// Module-level, so the shared read keeps its selection between renders.
const liveByTurn = (v: MemoryView) => byTurn(v.facts);

/** Facts injected into each turn (memory.py `uses`: recent_uses line_id is the turn_id). */
export const useTurnFacts = (enabled = true) => useMemory({ enabled, staleTime: 30_000, refetchOnMount: 'always', select: liveByTurn });
