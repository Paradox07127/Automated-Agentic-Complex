import { useQuery } from '@tanstack/react-query';
import { get, seg } from '../../bridge/agentd';
import type { MemoryRunsResponse } from '../../bridge/agentd-routes.generated';
import { EPISODES_KEY, useEpisodes } from '../../data/episodes';
import { fromEpisode, type Fact } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import i18next from '../../i18n';
import { usePlugins } from '../../shell/plugins';
import { dayText, stamp } from './model';

/** GET /memory/runs row (memory_service.py `list`). */
interface WireRun {
  run_id: string;
  started_at: number;
  finished_at: number | null;
  state: string;
  prompt_version: string;
}

/** GET /memory/runs/{id}: `detail` is null once redacted, after 48 h or for `redacted_reason`. */
interface WireRunDetail extends WireRun {
  redacted_reason: string | null;
  detail: {
    user_input: string;
    proposals: Array<{
      proposal: { operation: string; text?: string; evidence_quote?: string; target_quote?: string };
      receipt: { outcome?: string; fact_id?: string | null; error?: unknown };
    }>;
  } | null;
}

export const RUNS_KEY = ['memory', 'runs'] as const;
const RUNS_READ = 10;
/** Background consolidation runs that finished (memory_service.py `commit_extraction`); conversation turns arrive on /feed instead. */
const isExtract = (r: WireRun) => r.prompt_version.startsWith('memory_extract') && (r.state === 'committed' || r.state === 'no_new_knowledge');

const RUN_KEY = ['memory', 'run'] as const;
/** The reads a fact's 出处 quotes from. */
export const EVIDENCE_KEYS = [RUN_KEY, EPISODES_KEY] as const;

const readRun = (id: string) => get<WireRunDetail>(`/memory/runs/${seg(id)}`);
const runKey = (id: string) => [...RUN_KEY, id] as const;

/**
 * When the last consolidation batch finished; `pending` until the runs are read. `capped` while a daily usage cap
 * holds back the next batch (integration.py `memory_paused`).
 */
export function useLastConsolidation(enabled: boolean) {
  const runs = useQuery({
    queryKey: RUNS_KEY,
    queryFn: () => get<MemoryRunsResponse>(`/memory/runs?kinds=memory_extract&limit=${RUNS_READ}`),
    enabled,
  });
  const last = (runs.data?.runs ?? []).find(isExtract);
  return { lastAt: last ? (last.finished_at ?? last.started_at) * 1000 : null, capped: runs.data?.paused === 'usage_cap', pending: runs.isPending, error: runs.error };
}

/** What a fact or candidate was read from: a chat line (agent_run ref) or an activity episode. */
export type Evidence = Seen & ({ k: 'chat'; /** What stands in for a null quote. */ missing: string } | { k: 'obs'; /** The episode's day, `YYYY-MM-DD`. */ date: string; /** `id@YYYY-MM-DD`, the brief's `ep`. */ ep: string });
interface Seen {
  when: string;
  /** The episode's title; null for a chat line or an episode no longer listed. */
  title: string | null;
  /** The line she read it from, or the episode's apps; null once the run's detail is gone or when it kept no line. */
  quote: string | null;
}

/** Why a run's detail was dropped before its 48 h (integration.py `redact`); the pipeline sheet words them. */
const CLEARED = ['context_revoked', 'scope_revoked', 'context_changed', 'memory_changed', 'history_cleared'] as const;
type Cleared = (typeof CLEARED)[number];

function missing(d: WireRunDetail | undefined): string {
  const why = d?.redacted_reason;
  if (why == null) return i18next.t('memory:source.noQuote');
  if (why === 'expired') return i18next.t('memory:source.expired');
  if ((CLEARED as readonly string[]).includes(why)) return i18next.t('memory:source.cleared', { why: i18next.t(`pipeline:sheet.redactedWhy.${why as Cleared}`) });
  return i18next.t('memory:source.clearedAny');
}

const RUN_REF = /^(?:agent_run|role_run):(.+)$/;
const EPISODE_REF = /^episode:(\d+)@(\d{4}-\d{2}-\d{2})$/;

/**
 * The fact's latest episode ref, else its latest evidence ref, read through `/memory/runs/{id}` or `/episodes?date=`;
 * null when it has none (added by hand). A background run cites the episodes it read and then itself (memory_pipeline.py).
 */
export function useEvidence(f: Fact, now: number): { ev: Evidence | null; pending: boolean; error: boolean } {
  const ref = f.evidence.findLast((r) => EPISODE_REF.test(r)) ?? f.evidence.at(-1) ?? '';
  const run = RUN_REF.exec(ref)?.[1] ?? null;
  const ep = EPISODE_REF.exec(ref);
  // agentd serves a run only while AI 对话 is on; the stored facts stay readable without it.
  const ai = usePlugins().light_ai;
  const runQ = useQuery({ queryKey: runKey(run ?? ''), queryFn: () => readRun(run ?? ''), enabled: run != null && ai, staleTime: Infinity });
  const epQ = useEpisodes(ep?.[2] ?? '', { enabled: ep != null });
  if (run != null && !ai) return { ev: { k: 'chat', when: stamp(f.recorded_at, now), title: null, quote: null, missing: i18next.t('memory:source.aiOff') }, pending: false, error: false };
  if (run != null) {
    const d = runQ.data;
    const said = d?.detail?.proposals.find((p) => p.receipt.fact_id === f.id)?.proposal.evidence_quote || d?.detail?.user_input || null;
    return { ev: { k: 'chat', when: stamp(d ? d.started_at * 1000 : f.recorded_at, now), title: null, quote: said, missing: missing(d) }, pending: runQ.isPending, error: runQ.isError };
  }
  if (ep) {
    const w = epQ.data?.episodes.find((e) => String(e.id) === ep[1]);
    const e = w ? fromEpisode(w) : null;
    const [, m = 0, d = 0] = ep[2]?.split('-').map(Number) ?? [];
    const day = e ? dayText(e.start, now) : i18next.t('memory:day.date', { month: m, day: d });
    const span = e ? `${formatClock(e.start)}${e.end != null ? `–${formatClock(e.end)}` : ''}` : '';
    return {
      ev: { k: 'obs', date: ep[2]!, ep: `${ep[1]}@${ep[2]}`, when: `${day}${span ? ` ${span}` : ''}`, title: e?.title ?? null, quote: e?.apps.length ? e.apps.join(' │ ') : null },
      pending: epQ.isPending,
      error: epQ.isError,
    };
  }
  return { ev: null, pending: false, error: false };
}
