import { useQueries, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { get, seg } from '../../bridge/agentd';
import type { MemoryRunsResponse, SummaryRunsResponse } from '../../bridge/agentd-routes.generated';
import { useEpisodes } from '../../data/episodes';
import { dayKey, fromSummaryRun, type SummaryRun } from '../../domain';
import { secToMs } from '../../domain/units';
import i18next from '../../i18n';

/** One interpretation run, with the episode it produced read as 「应用 · 标题」. */
export interface InterpRun extends SummaryRun {
  piece: string | null;
}

/** No event marks a new interpretation run or task guess; their reads poll this often. */
export const INTERP_POLL_MS = 30_000;

/** Today's observation_interpret runs, newest first; `day` as /summary/runs?date= takes it. */
export function useInterp(enabled: boolean, day: string) {
  const runs = useQuery({
    queryKey: ['pipeline', 'interp', day],
    queryFn: async () =>
      (await get<SummaryRunsResponse>(`/summary/runs?date=${day}&kinds=observation_interpret`)).runs.map(fromSummaryRun).sort((a, b) => b.at - a.at),
    enabled,
    refetchInterval: INTERP_POLL_MS,
  });
  const eps = useEpisodes(day, { enabled: enabled && (runs.data ?? []).some((r) => r.episodeId != null), select: (r) => r.episodes });
  const data = useMemo((): InterpRun[] | undefined => {
    const piece = (id: number | null) => {
      const e = id == null ? undefined : eps.data?.find((x) => x.id === id);
      return e ? [e.apps?.[0], e.title].filter(Boolean).join(' │ ') : null;
    };
    return runs.data?.map((r) => ({ ...r, piece: piece(r.episodeId) }));
  }, [runs.data, eps.data]);
  // Reading only these keeps react-query from drawing the page again for a poll that changed nothing.
  return { data, error: runs.error, isError: runs.isError };
}

/** Times are epoch seconds. */
type WireRun = MemoryRunsResponse['runs'][number];

/** GET /memory/runs/{id} (memory_service.py `get`); `detail` is null once redacted, `events` stay. */
export interface WireRunDetail extends WireRun {
  detail: {
    user_input: string;
    request: string;
    request_truncated: boolean;
    proposals: Array<{
      proposal: { operation: string; text?: string; evidence_quote?: string; target_quote?: string };
      receipt: { outcome?: string; fact_id?: string | null; error?: { code?: string } | null };
    }>;
    output?: string | null;
  } | null;
  events: Array<{ seq: number; at: number; event: string } & Record<string, unknown>>;
}

export const lastReason = (events: WireRunDetail['events']): string | null =>
  events.findLast((e): e is typeof e & { reason: string } => typeof e.reason === 'string' && e.reason !== '')?.reason ?? null;

/** 用途：后台整理（memory_pipeline.py）或对话中（这一轮对话里写的）。 */
export type Purpose = 'extract' | 'chat' | 'other';
const PURPOSE: Readonly<Record<string, Purpose>> = { memory_extract: 'extract', conversation: 'chat' };
export const purposeOf = (promptVersion: string): Purpose => PURPOSE[promptVersion.replace(/-v\d+$/, '')] ?? 'other';
export const purposeLabel = (p: Purpose) => i18next.t(`pipeline:purpose.${p}`);

export interface Run {
  id: string;
  purpose: Purpose;
  state: string;
  at: number;
  end: number | null;
  model: string | null;
  /** Set once agentd dropped the run's detail (expired, memory changed, context revoked). */
  redacted: string | null;
}

export interface Change {
  op: 'add' | 'upd' | 'del';
  text: string;
  was?: string;
  cand: boolean;
}

export interface Digest {
  changes: Change[];
  code: string | null;
}

/** Receipt outcomes that wrote something (memory_service.py); `unchanged`, `rejected` and the rest wrote nothing. */
const OP: Readonly<Record<string, Change['op']>> = { stored: 'add', candidate: 'add', corrected: 'upd', forgotten: 'del' };
const RUNS_READ = 12;
/** The most /memory/runs returns: without /summary/runs, today's batches are looked for among this many newest runs. */
const RUNS_SCAN = 100;

export function digestOf(d: WireRunDetail): Digest {
  const changes = (d.detail?.proposals ?? []).flatMap(({ proposal: p, receipt: r }): Change[] => {
    const op = r.outcome == null ? undefined : OP[r.outcome];
    const text = p.text || p.target_quote || '';
    if (!op || !text) return [];
    return [{ op, text, ...(op === 'upd' && p.target_quote && p.target_quote !== text ? { was: p.target_quote } : {}), cand: r.outcome === 'candidate' }];
  });
  return { changes, code: lastReason(d.events) };
}

const runOf = (w: WireRun): Run => ({
  id: w.run_id,
  purpose: purposeOf(w.prompt_version),
  state: w.state,
  at: secToMs(w.started_at),
  end: w.finished_at == null ? null : secToMs(w.finished_at),
  model: w.model,
  redacted: w.redacted_reason,
});

const RUNS_KEY = ['pipeline', 'runs'] as const;

const batchOf = (s: SummaryRun): Run => ({
  id: s.id,
  purpose: 'extract',
  state: s.outcome,
  at: s.at,
  end: s.outcome === 'running' ? null : s.at + s.durationMs,
  model: s.model,
  redacted: null,
});

/** `data`: the newest runs of every purpose, mostly chat and interpretation; `today`: all of `day`'s consolidation batches, from
 *  /summary/runs when its plug-in is on (`summary`). A run's detail holds what the user said: only its digest is kept. */
export function useRuns(enabled: boolean, day: string, summary: boolean) {
  const runs = useQuery({
    queryKey: RUNS_KEY,
    queryFn: async () => {
      const b = await get<MemoryRunsResponse>(`/memory/runs?limit=${RUNS_READ}`);
      return { runs: b.runs.map(runOf), capped: b.paused === 'usage_cap' };
    },
    enabled,
  });
  const today = useQuery({
    queryKey: [...RUNS_KEY, 'today', day, summary],
    queryFn: async () =>
      summary
        ? (await get<SummaryRunsResponse>(`/summary/runs?date=${day}&kinds=memory_extract`)).runs.map(fromSummaryRun).sort((a, b) => b.at - a.at).map(batchOf)
        : (await get<MemoryRunsResponse>(`/memory/runs?limit=${RUNS_SCAN}`)).runs.map(runOf).filter((r) => r.purpose === 'extract' && dayKey(r.at) === day),
    enabled,
  });
  const listed = runs.data?.runs;
  const all = [...(listed ?? []), ...(today.data ?? []).filter((r) => !listed?.some((x) => x.id === r.id))];
  const details = useQueries({
    queries: all.map((r) => ({
      queryKey: ['pipeline', 'run', r.id, r.state, r.redacted],
      queryFn: async () => digestOf(await get<WireRunDetail>(`/memory/runs/${seg(r.id)}`)),
      staleTime: r.state === 'running' ? 0 : 60_000,
      gcTime: 0,
    })),
  });
  const digest = new Map<string, Digest>();
  const unread = new Set<string>();
  all.forEach((r, i) => {
    const d = details[i];
    if (d?.data) digest.set(r.id, d.data);
    else if (d?.isError) unread.add(r.id);
  });
  return { ...runs, data: listed, capped: runs.data?.capped ?? false, today, digest, unread };
}
