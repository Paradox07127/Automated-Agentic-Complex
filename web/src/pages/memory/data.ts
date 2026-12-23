import { useQuery } from '@tanstack/react-query';
import { get, seg } from '../../bridge/agentd';
import type { MemoryRunResponse, MemoryRunsResponse } from '../../bridge/agentd-routes.generated';
import { EPISODES_KEY, useEpisodes } from '../../data/episodes';
import { fromEpisode, type Fact } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import i18next from '../../i18n';
import { usePlugins } from '../../shell/plugins';
import { stamp } from './model';

/** GET /memory/runs/{id}: `detail` is null once redacted, after 48 h or for `redacted_reason`. */
type RunDetail = Omit<MemoryRunResponse, 'detail'> & {
  detail: {
    user_input: string;
    proposals: Array<{ proposal: { evidence_quote?: string }; receipt: { fact_id?: string | null } }>;
  } | null;
};

export const RUNS_KEY = ['memory', 'runs'] as const;
const RUN_KEY = ['memory', 'run'] as const;
export const EVIDENCE_KEYS = [RUN_KEY, EPISODES_KEY] as const;

/**
 * When the last consolidation batch finished; `pending` until the runs are read. `capped`: which daily limit
 * holds back the next batch (GET /memory/runs `paused`), the user's own (usage_cap) or the runs a day (day_cap).
 */
export function useLastConsolidation(enabled: boolean) {
  const runs = useQuery({
    queryKey: RUNS_KEY,
    queryFn: () => get<MemoryRunsResponse>('/memory/runs?kinds=memory_extract&limit=10'),
    enabled,
  });
  const last = runs.data?.runs.find((r) => r.state === 'committed' || r.state === 'no_new_knowledge');
  return { lastAt: last ? (last.finished_at ?? last.started_at) * 1000 : null, capped: runs.data?.paused ?? null, pending: runs.isPending, error: runs.error };
}

/** What a fact or candidate was read from: a chat line (agent_run ref) or an activity episode. */
export type Evidence = {
  when: string;
  /** The line she read it from, or the episode's apps; null once the run's detail is gone or when it kept no line. */
  quote: string | null;
} & (
  | { k: 'chat'; /** What stands in for a null quote. */ missing: string }
  | { k: 'obs'; /** Null for an episode no longer listed. */ title: string | null; /** `YYYY-MM-DD`. */ date: string; /** `id@YYYY-MM-DD`, the brief's `ep`. */ ep: string }
);

/** Why a run's detail was dropped before its 48 h (integration.py `redact`); the pipeline sheet words them. */
const CLEARED = ['context_revoked', 'scope_revoked', 'context_changed', 'memory_changed', 'history_cleared'] as const;

function missing(why: string | null | undefined): string {
  if (why == null) return i18next.t('memory:source.noQuote');
  if (why === 'expired') return i18next.t('memory:source.expired');
  const known = CLEARED.find((c) => c === why);
  return known ? i18next.t('memory:source.cleared', { why: i18next.t(`memory:source.redactedWhy.${known}`) }) : i18next.t('memory:source.clearedAny');
}

/**
 * The fact's latest episode ref, else its latest evidence ref, read through `/memory/runs/{id}` or `/episodes?date=`;
 * null when it has none (added by hand). A background run cites the episodes it read and then itself (memory_pipeline.py).
 */
export function useEvidence(f: Fact, now: number): { ev: Evidence | null; pending: boolean; error: boolean } {
  const ep = f.episode_refs.at(-1);
  const run = ep ? undefined : /^(?:agent_run|role_run):(.+)$/.exec(f.evidence.at(-1) ?? '')?.[1];
  // agentd serves a run only while AI 对话 is on; the stored facts stay readable without it.
  const ai = usePlugins().light_ai;
  const runQ = useQuery({ queryKey: [...RUN_KEY, run], queryFn: () => get<RunDetail>(`/memory/runs/${seg(run!)}`), enabled: run != null && ai, staleTime: Infinity });
  const epQ = useEpisodes(ep?.date ?? '', { enabled: ep != null });
  if (ep) {
    const w = epQ.data?.episodes.find((e) => String(e.id) === ep.id);
    const e = w && fromEpisode(w);
    const [, month, day] = ep.date.split('-').map(Number);
    const when = e ? `${stamp(e.start, now)}${e.end != null ? `–${formatClock(e.end)}` : ''}` : i18next.t('memory:day.date', { month: month!, day: day! });
    return { ev: { k: 'obs', date: ep.date, ep: `${ep.id}@${ep.date}`, when, title: e?.title ?? null, quote: e?.apps.join(' │ ') || null }, pending: epQ.isPending, error: epQ.isError };
  }
  if (run == null) return { ev: null, pending: false, error: false };
  const d = ai ? runQ.data : undefined;
  const quote = d?.detail?.proposals.find((p) => p.receipt.fact_id === f.id)?.proposal.evidence_quote || d?.detail?.user_input || null;
  return {
    ev: { k: 'chat', when: stamp(d ? d.started_at * 1000 : f.recorded_at, now), quote, missing: ai ? missing(d?.redacted_reason) : i18next.t('memory:source.aiOff') },
    pending: ai && runQ.isPending,
    error: ai && runQ.isError,
  };
}
