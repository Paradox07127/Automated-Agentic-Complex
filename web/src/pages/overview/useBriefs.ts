import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { AgentdCallError, del, get, post, seg } from '../../bridge/agentd';
import type { ObservationBriefDismissedResponse, ObservationBriefsRequestedResponse, ObservationBriefsResponse } from '../../bridge/agentd-routes.generated';
import { DAY } from '../../domain/units';
import i18next from '../../i18n';
import { errorText, isOne } from '../../features/observe/data';

const PERIODS = ['daily', 'weekly'] as const;

export const periodName = (period: string) => (isOne(PERIODS, period) ? i18next.t(`observe:briefs.period.${period}`) : i18next.t('observe:briefs.report'));

/** `2026-10-28` as 10月28日; a weekly's date is its Monday. */
export function dateLabel(period: string, date: string): string {
  const [, m = 0, d = 0] = date.split('-').map(Number);
  return i18next.t(period === 'weekly' ? 'observe:briefs.week' : 'observe:briefs.date', { month: m, day: d });
}

export type Brief = ObservationBriefsResponse['reports'][number];

const LIST = ['observe', 'briefs'] as const;

const REASONS = ['brief_busy', 'brief_disabled', 'brief_period_incomplete', 'brief_period_expired', 'worklog_unavailable'] as const;

export const briefError = (e: unknown): string =>
  e instanceof AgentdCallError && isOne(REASONS, e.code) ? i18next.t(`observe:briefErrors.${e.code}`) : errorText(e);

const lastDay = (r: Brief) => Date.parse(r.date) + (r.period === 'weekly' ? 6 * DAY : 0);

export function useBriefs() {
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: LIST,
    queryFn: () => get<ObservationBriefsResponse>('/observation/briefs'),
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    const reread = () => void qc.invalidateQueries({ queryKey: LIST });
    return getBridge().feed.subscribe((e) => e.event === 'observation_brief' && reread(), reread);
  }, [qc]);
  // A week ends with its Sunday's daily.
  const reports = [...(list.data?.reports ?? [])].sort((a, b) => lastDay(b) - lastDay(a) || a.period.localeCompare(b.period));
  const dismiss = async (id: string) => {
    await del<ObservationBriefDismissedResponse>(`/observation/briefs/${seg(id)}`);
    qc.setQueryData<ObservationBriefsResponse>(LIST, (d) => d && { ...d, reports: d.reports.filter((r) => r.id !== id) });
  };
  /** Yesterday's daily; agentd writes it in the background. Ends once the list tells of it. */
  const generate = async (period = 'daily', date?: string) => {
    const r = await post<ObservationBriefsRequestedResponse>('/observation/briefs', { period, ...(date ? { date } : {}) });
    await qc.invalidateQueries({ queryKey: LIST });
    return r;
  };
  return { list, reports, dismiss, generate };
}
