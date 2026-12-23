import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { get } from '../bridge/agentd';
import type { MemoryResponse } from '../bridge/agentd-routes.generated';
import { appNow } from '../bridge/clock';
import { fromFact, type Fact, type FactCounts } from '../domain';

/** The one cache entry for `GET /memory`: the memory, home, pipeline, observe, chat and trace pages read it. */
export const FACTS_KEY = ['memory', 'facts'] as const;

/** `GET /memory` with the facts read at `now`; `recording` is the inverse of agentd's `paused`. */
export interface MemoryView {
  recording: boolean;
  facts: Fact[];
  counts: FactCounts;
}

/** The read of one character's own facts is cached apart from the whole memory. */
export const factsKey = (owner: string | null): readonly string[] => (owner ? [...FACTS_KEY, owner] : FACTS_KEY);

/** The explicit per-character filter, distinct from the legacy `owner=shared` filter. */
export const characterMemoryOwner = (id: string): string => encodeURIComponent(`character:${id}`);

/** `owner`: a character id, to read only the facts private to her. */
export async function readMemory(now: number, owner: string | null = null): Promise<MemoryView> {
  const w = await get<MemoryResponse>(owner ? `/memory?owner=${characterMemoryOwner(owner)}` : '/memory');
  return { recording: !w.paused, facts: w.facts.map((f) => fromFact(f, now)), counts: w.counts };
}

export function useMemory<T = MemoryView>({ owner = null, ...opts }: Omit<UseQueryOptions<MemoryView, Error, T, readonly string[]>, 'queryKey' | 'queryFn'> & { owner?: string | null } = {}) {
  return useQuery({ ...opts, queryKey: factsKey(owner), queryFn: () => readMemory(appNow(), owner) });
}
