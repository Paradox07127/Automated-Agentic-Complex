import { useQuery } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import type { MemoryRunsResponse } from '../../bridge/agentd-routes.generated';
import { useEpisodes } from '../../data/episodes';
import { usePlugins } from '../../shell/plugins';
import { fromEpisode, type Fact } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import i18next from '../../i18n';
import { dayText, stamp } from './model';

export const RUNS_KEY = ['memory', 'runs'] as const;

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

/** What a fact was read from: the user's words in a chat, or the screen. */
export type Evidence =
  | { k: 'chat'; when: string; /** The words, of up to 200 characters; null when none are kept. */ quote: string | null }
  | {
      k: 'obs';
      when: string;
      /** The activity episode; null when none was made of what she saw, or 简报 is off. */
      episode: { /** Null once it is no longer listed. */ title: string | null; apps: string; /** `YYYY-MM-DD`. */ date: string; /** `id@YYYY-MM-DD`, the brief's `ep`. */ ep: string } | null;
    };

/** memory.py `quoted`: the user's words, none once the memory was corrected. */
const QUOTE = /^quote:(\d{4}-\d{2}-\d{2}):(.*)$/s;

/** null when it was added by hand or by another program. */
export function useEvidence(f: Fact, now: number): { ev: Evidence | null; pending: boolean; error: boolean } {
  const said = f.evidence.map((ref) => QUOTE.exec(ref)).findLast((m) => m != null);
  const ep = said ? undefined : f.episode_refs.at(-1);
  const briefs = usePlugins().daily_brief;
  const epQ = useEpisodes(ep?.date ?? '', { enabled: briefs && ep != null });
  const is = (ev: Evidence | null) => ({ ev, pending: false, error: false });
  if (said) return is({ k: 'chat', when: dayText(Date.parse(`${said[1]!}T00:00`), now), quote: said[2] || null });
  if (ep) {
    const w = epQ.data?.episodes.find((e) => String(e.id) === ep.id);
    const e = w && fromEpisode(w);
    const [, month, day] = ep.date.split('-').map(Number);
    const when = e ? `${stamp(e.start, now)}${e.end != null ? `–${formatClock(e.end)}` : ''}` : i18next.t('memory:day.date', { month: month!, day: day! });
    if (!briefs) return is({ k: 'obs', when, episode: null });
    return { ev: { k: 'obs', when, episode: { title: e?.title ?? null, apps: e?.apps.join(' │ ') ?? '', date: ep.date, ep: `${ep.id}@${ep.date}` } }, pending: epQ.isPending, error: epQ.isError };
  }
  const when = stamp(f.recorded_at, now);
  if (f.evidence.some((ref) => ref.startsWith('requires:'))) return is({ k: 'obs', when, episode: null });
  return is(f.evidence.some((ref) => /^(?:agent|role)_run:/.test(ref)) ? { k: 'chat', when, quote: null } : null);
}
