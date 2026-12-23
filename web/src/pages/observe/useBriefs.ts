// 观察简报（character_agent/routes/observation_briefs_http.py）：列表、单份、不再显示、现在生成。
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { AgentdCallError, del, get, post, seg } from '../../bridge/agentd';
import type { ObservationBriefDismissedResponse, ObservationBriefResponse, ObservationBriefsRequestedResponse, ObservationBriefsResponse } from '../../bridge/agentd-routes.generated';
import i18next from '../../i18n';
import { errorText, isOne } from './data';

const PERIODS = ['daily', 'weekly'] as const;

/** Attempt states that ended without a report; agentd offers a retry for each (observation_briefs.py `attempts`). */
export const NOT_WRITTEN: readonly string[] = ['failed', 'interrupted', 'cancelled', 'invalidated'];

/** 日报 / 周报, or 简报 for a period this list does not know. */
export const periodName = (period: string) => (isOne(PERIODS, period) ? i18next.t(`observe:briefs.period.${period}`) : i18next.t('observe:briefs.report'));

/** `2026-10-28` as 10月28日; a weekly's date is its Monday. */
export function dateLabel(period: string, date: string): string {
  const [, m = 0, d = 0] = date.split('-').map(Number);
  return i18next.t(period === 'weekly' ? 'observe:briefs.week' : 'observe:briefs.date', { month: m, day: d });
}

export type Brief = ObservationBriefsResponse['reports'][number];
/** GET /observation/briefs/:id: the whole report, or only its state while it is not a completed one. */
export type BriefStatus = Partial<Brief> & { id: string; state: string };

const LIST = ['observe', 'briefs'] as const;

export const POLL_MS = 5 * 60_000;

const REASONS = ['brief_busy', 'brief_disabled', 'brief_period_incomplete', 'brief_period_expired', 'brief_not_found', 'observation_briefs_unavailable'] as const;

export const briefError = (e: unknown): string =>
  e instanceof AgentdCallError && (REASONS as readonly string[]).includes(e.code) ? i18next.t(`observe:briefErrors.${e.code as (typeof REASONS)[number]}`) : errorText(e);

/** `pollSince`: when a report was asked for, read every 2 s for POLL_MS from then; agentd announces no report it found nothing to write from. */
export function useBriefs(pollSince: number | null = null) {
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: LIST,
    queryFn: () => get<ObservationBriefsResponse>('/observation/briefs'),
    refetchOnWindowFocus: false,
    refetchInterval: () => (pollSince != null && Date.now() - pollSince < POLL_MS ? 2000 : false),
  });
  // observation_briefs.py publishes when a report is written, dismissed or deleted; 现在生成 answers before the model is done.
  useEffect(
    () =>
      getBridge().feed.subscribe(
        (e) => {
          if (e.event !== 'observation_brief') return;
          void qc.invalidateQueries({ queryKey: LIST });
          // An invalidated, dismissed or deleted report's text must not stay on screen; `deleted` names no id, nor does bad data.
          let id: string | undefined;
          try {
            ({ id } = JSON.parse(e.data) as { id?: string });
          } catch {
            id = undefined;
          }
          void qc.resetQueries({ queryKey: id ? ['observe', 'brief', id] : ['observe', 'brief'] });
        },
        () => {
          void qc.invalidateQueries({ queryKey: LIST });
          void qc.resetQueries({ queryKey: ['observe', 'brief'] });
        },
      ),
    [qc],
  );
  // agentd sends them by end time, newest first; a week ends with its Sunday's daily.
  const reports = [...(list.data?.reports ?? [])].sort((a, b) => b.end - a.end || a.period.localeCompare(b.period));
  const dismiss = async (id: string) => {
    await del<ObservationBriefDismissedResponse>(`/observation/briefs/${seg(id)}`);
    qc.setQueryData<ObservationBriefsResponse>(LIST, (d) => d && { ...d, reports: d.reports.filter((r) => r.id !== id) });
  };
  /** Yesterday's daily; agentd writes it in the background and answers 202 at once. */
  const generate = async (period = 'daily', date?: string) => {
    const r = await post<ObservationBriefsRequestedResponse>('/observation/briefs', { period, ...(date ? { date } : {}), retry: true });
    void qc.invalidateQueries({ queryKey: LIST });
    return r.id;
  };
  return { list, reports, settings: list.data?.settings ?? null, dismiss, generate };
}

export function useBrief(id: string | null) {
  return useQuery({
    queryKey: ['observe', 'brief', id],
    queryFn: () => get<ObservationBriefResponse>(`/observation/briefs/${seg(id ?? '')}`),
    enabled: id != null,
    // The text quotes what was observed; nothing is kept after the sheet closes.
    gcTime: 0,
  });
}
