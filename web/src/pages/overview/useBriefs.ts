import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { AgentdCallError, del, get, post, seg } from '../../bridge/agentd';
import type { ObservationBriefDismissedResponse, ObservationBriefResponse, ObservationBriefsRequestedResponse, ObservationBriefsResponse } from '../../bridge/agentd-routes.generated';
import i18next from '../../i18n';
import { errorText, isOne } from '../../features/observe/data';

const PERIODS = ['daily', 'weekly'] as const;

/** Attempt states that ended without a report; agentd offers a retry for each (observation_briefs.py `attempts`). */
export const NOT_WRITTEN: readonly string[] = ['failed', 'interrupted', 'cancelled', 'invalidated'];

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

const REASONS = ['brief_busy', 'brief_disabled', 'brief_period_incomplete', 'brief_period_expired', 'brief_not_found', 'observation_briefs_unavailable'] as const;

export const briefError = (e: unknown): string =>
  e instanceof AgentdCallError && isOne(REASONS, e.code) ? i18next.t(`observe:briefErrors.${e.code}`) : errorText(e);

/** `onState` (stable): a report's state as agentd announces it, or as the list has it after the feed was down. */
export function useBriefs(onState?: (id: string, state: string) => void) {
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: LIST,
    queryFn: () => get<ObservationBriefsResponse>('/observation/briefs'),
    refetchOnWindowFocus: false,
  });
  // The text of a report that is gone must not stay on screen; `deleted` names no id.
  useEffect(() => {
    const reread = (id?: string) => {
      void qc.resetQueries({ queryKey: id ? ['observe', 'brief', id] : ['observe', 'brief'] });
      return qc.invalidateQueries({ queryKey: LIST });
    };
    return getBridge().feed.subscribe(
      (e) => {
        if (e.event !== 'observation_brief') return;
        const { id, state } = JSON.parse(e.data) as { id?: string; state: string };
        void reread(id);
        if (id) onState?.(id, state);
      },
      () => void reread().then(() => qc.getQueryData<ObservationBriefsResponse>(LIST)?.attempts.forEach((a) => onState?.(a.id, a.state))),
    );
  }, [qc, onState]);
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
    return r;
  };
  return { list, reports, dismiss, generate };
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
