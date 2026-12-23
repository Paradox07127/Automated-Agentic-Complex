// Demos `full` and `sparse` read the prototype data on the fake bridge instead of agentd.
import { useDemo } from '../../shell/demo';
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import { useMemory, type MemoryView } from '../../data/memory';
import { isoWithOffset, type Fact, type FactUse } from '../../domain';
import { DAY } from '../../domain/units';
import type { WireTraceTurn } from '../../domain/wire';
import { demo as slot } from './demoSlot';
import type { ChatDemoSource } from './demoTypes';
import { appNow } from '../../bridge/clock';

/** trace_store.py PAGE_MAX. */
const ROW_LIMIT = 200;

/** The prototype data of `full` / `sparse`, only on the fake bridge. */
function demoSource(demo: string | null): ChatDemoSource | null {
  if (window.agenticComplex) return null;
  return demo === 'full' || demo === 'sparse' ? (slot.sources?.[demo] ?? null) : null;
}

/** The preview state of a page that shows turns: `off` reads nothing, `src` stands in for agentd. */
export function useTurnDemo() {
  const d = useDemo();
  const off = d.state === 'loading' || d.state === 'empty';
  return { ...d, off, live: !off && d.state !== 'error', src: demoSource(d.demo) };
}

/** `/trace/turns` of the last 24 h by turn_id. */
export function useTraceRows(enabled: boolean, src: ChatDemoSource | null) {
  return useQuery({
    queryKey: ['chat-trace-rows', src ? src.rows.length : 'live'],
    queryFn: async (): Promise<Map<string, WireTraceTurn>> => {
      const rows = src ? src.rows : (await get<{ turns: WireTraceTurn[] }>(`/trace/turns?since=${encodeURIComponent(isoWithOffset(appNow() - DAY))}&limit=${ROW_LIMIT}`)).turns;
      return new Map(rows.map((r) => [r.turn_id, r]));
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
export function useTurnFacts(enabled: boolean, src: ChatDemoSource | null): { data: Map<string, TiMem[]> | undefined } {
  const live = useMemory({ enabled: enabled && src == null, staleTime: 30_000, refetchOnMount: 'always', select: liveByTurn });
  const demo = useMemo(
    () => (src ? byTurn(src.facts.map((f) => ({ id: f.fact_id, text: f.text, uses: f.recent_uses.map((u) => ({ line_id: u.line_id, how: u.mode })) }))) : undefined),
    [src],
  );
  return { data: src ? (enabled ? demo : undefined) : live.data };
}

/** Facts a turn added: only the demo source knows them (`/memory/runs` does not name the turn). */
export const learnedOf = (src: ChatDemoSource | null, turnId: string): TiMem[] =>
  (src?.learned[turnId] ?? []).flatMap((id) => src!.facts.filter((f) => f.fact_id === id).map((f) => ({ id, text: f.text })));
