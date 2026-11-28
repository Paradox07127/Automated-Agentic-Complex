// Turn reads behind the turn tags, memory tags and 轮次详情: `/trace/turns` paired by turn_id (front-end
// version), one turn's events, and the facts whose recent uses name the turn. Demos `full` and `sparse` read the
// prototype data on the fake bridge instead.
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import { useMemory, type MemoryView } from '../../data/memory';
import { isoWithOffset, type Fact, type FactUse } from '../../domain';
import type { WireTraceTurn } from '../../domain/wire';
import { demo as slot } from './demoSlot';
import type { ChatDemoSource } from './demoTypes';
import type { TiMem } from './turnTrace';
import { clock } from './useChatData';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** trace_store.py PAGE_MAX. */
const ROW_LIMIT = 200;

/** The prototype data of `full` / `sparse`, only on the fake bridge. */
export function demoSource(demo: string | null): ChatDemoSource | null {
  if (window.agenticComplex) return null;
  return demo === 'full' ? (slot.sources?.full ?? null) : demo === 'sparse' ? (slot.sources?.sparse ?? null) : null;
}

/** `/trace/turns` of the last 24 h by turn_id. */
export function useTraceRows(enabled: boolean, src: ChatDemoSource | null) {
  return useQuery({
    queryKey: ['chat-trace-rows', src ? src.rows.length : 'live'],
    queryFn: async (): Promise<Map<string, WireTraceTurn>> => {
      const rows = src ? src.rows : (await get<{ turns: WireTraceTurn[] }>(`/trace/turns?since=${encodeURIComponent(isoWithOffset(clock() - DAY_MS))}&limit=${ROW_LIMIT}`)).turns;
      return new Map(rows.map((r) => [r.turn_id, r]));
    },
    enabled,
    retry: false,
    staleTime: 30_000,
  });
}

/** A saved link can name a turn outside the recent list. Ask the store for that exact row. */
export function useTraceRow(id: string | null, by: 'turn_id' | 'trace_id', enabled = true) {
  return useQuery({
    queryKey: ['trace-exact', by, id],
    queryFn: async () => (await get<{ turns: WireTraceTurn[] }>(`/trace/turns?${by}=${encodeURIComponent(id ?? '')}&limit=1`)).turns[0] ?? null,
    enabled: enabled && id != null,
    retry: false,
    staleTime: 5_000,
  });
}

type TurnFact = Pick<Fact, 'id' | 'text'> & { uses: ReadonlyArray<Pick<FactUse, 'line_id' | 'how'>> };

function byTurn(facts: ReadonlyArray<TurnFact>): Map<string, TiMem[]> {
  const by = new Map<string, TiMem[]>();
  for (const f of facts)
    for (const u of f.uses)
      if (u.how === 'injected' && !(by.get(u.line_id) ?? []).some((m) => m.id === f.id)) by.set(u.line_id, [...(by.get(u.line_id) ?? []), { id: f.id, text: f.text }]);
  return by;
}

// Module-level, so the shared read keeps its selection between renders.
const liveByTurn = (v: MemoryView) => byTurn(v.facts);

/** Facts injected into each turn (memory.py `uses`: recent_uses line_id is the turn_id). */
export function useTurnFacts(enabled: boolean, src: ChatDemoSource | null): { data: Map<string, TiMem[]> | undefined } {
  const live = useMemory({ enabled: enabled && src == null, retry: false, staleTime: 30_000, refetchOnMount: 'always', select: liveByTurn });
  const demo = useMemo(
    () => (src ? byTurn(src.facts.map((f) => ({ id: f.fact_id, text: f.text, uses: f.recent_uses.map((u) => ({ line_id: u.line_id, how: u.mode })) }))) : undefined),
    [src],
  );
  return { data: src ? (enabled ? demo : undefined) : live.data };
}

/** Facts a turn added: only the demo source knows them (`/memory/runs` does not name the turn). */
export function learnedOf(src: ChatDemoSource | null, turnId: string): TiMem[] {
  if (!src) return [];
  return (src.learned[turnId] ?? []).flatMap((id) => {
    const f = src.facts.find((x) => x.fact_id === id);
    return f ? [{ id: f.fact_id, text: f.text }] : [];
  });
}
