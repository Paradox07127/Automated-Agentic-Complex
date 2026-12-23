import { useDemo } from '../../shell/demo';
import { useQuery } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import { useMemory, type MemoryView } from '../../data/memory';
import { isoWithOffset, type Fact, type FactUse } from '../../domain';
import { DAY } from '../../domain/units';
import type { WireTraceTurn } from '../../domain/wire';
import { appNow } from '../../bridge/clock';

/** trace_store.py PAGE_MAX. */
const ROW_LIMIT = 200;

/** The preview state of a page that shows turns: `off` reads nothing. */
export function useTurnDemo() {
  const { state, still } = useDemo();
  const off = state === 'loading' || state === 'empty';
  return { state, still, off, live: !off && state !== 'error' };
}

/** `/trace/turns` of the last 24 h by turn_id. */
export function useTraceRows(enabled: boolean) {
  return useQuery({
    queryKey: ['chat-trace-rows'],
    queryFn: async (): Promise<Map<string, WireTraceTurn>> => {
      const { turns } = await get<{ turns: WireTraceTurn[] }>(`/trace/turns?since=${encodeURIComponent(isoWithOffset(appNow() - DAY))}&limit=${ROW_LIMIT}`);
      return new Map(turns.map((r) => [r.turn_id, r]));
    },
    enabled,
    staleTime: 30_000,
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
export const useTurnFacts = (enabled: boolean) => useMemory({ enabled, staleTime: 30_000, refetchOnMount: 'always', select: liveByTurn });
