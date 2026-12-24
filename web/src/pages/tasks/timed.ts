// 定时 tab data: the one list of what comes later (GET /timed) and its writes, the scopes and conversations a task can use, and the wording of its times.
import { DAY } from '../../domain/units';
import { useCallback, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AgentdCallError, del, get, post, put, seg } from '../../bridge/agentd';
import type { TimedEntryResponse, TimedResponse } from '../../bridge/agentd-routes.generated';
import { useKeptError } from '../../data/keptError';
import { explain } from '../../domain/errorText';
import { localMidnight, type WireConversation } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { weekdayLabel, type Timed, type TimedEvent } from '../../domain/timed';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { SCOPES_QUERY } from '../settings/api';
import { scopeLive, type WireScope } from '../settings/wire';

/** Why work was not done or could not be saved, for the codes that name a fix. */
export function timedError(code: string | null): string | null {
  switch (code) {
    case 'scope_expired':
    case 'scope_revoked':
    case 'unknown_scope':
    case 'scope_changed':
    case 'conversation_unavailable':
    case 'missed':
    case 'plugin_off':
    case 'time_passed':
      return i18next.t(`tasks:schedules.error.${code}`);
    default: return null;
  }
}

function errMsg(e: unknown): string {
  if (e instanceof AgentdCallError) return timedError(e.code) ?? explain(e).text;
  if (e instanceof Error && e.message) return e.message;
  return i18next.t('tasks:schedules.failedRetry');
}

/** The reminders and the work not over yet; work that was not done stays with its reason. */
export const useTimed = (enabled: boolean) =>
  useQuery({
    queryKey: ['timed'],
    enabled,
    queryFn: async () => {
      const { timed } = await get<TimedResponse>('/timed');
      return {
        reminders: timed.filter((e) => e.does === 'tell' && (e.state === 'on' || e.state === 'off')),
        work: timed.filter((e) => e.does === 'work' && e.state !== 'done'),
      };
    },
  });

export interface Choice {
  id: string;
  label: string;
}

/** The scopes in force at `now` (the page clock): what a schedule may read. */
export function useScopeChoices(enabled: boolean, now: number) {
  const inForce = useCallback(
    (list: WireScope[]) => list.filter((s) => scopeLive(s, now)).map((s): Choice & { expires: number | null } => ({
      id: s.scope_id, label: [...s.roots, ...(s.files ?? [])].map((e) => e.path).join(i18next.t('features:shared.listSep')) || s.output.path, expires: s.expires_at === null ? null : s.expires_at * 1000,
    })),
    [now],
  );
  return useKeptError(useQuery({ ...SCOPES_QUERY, enabled, staleTime: 30_000, select: inForce }));
}

/** The conversations a schedule may report to. */
export const convChoices = (list: WireConversation[]) => list.filter((c) => !c.archived).map((c): Choice => ({ id: c.id, label: c.title || i18next.t('tasks:schedules.untitledConv') }));

export type TimedPayload = Partial<Pick<Timed, 'clock' | 'days'>> & Pick<Timed, 'scope_id' | 'conversation_id'> & { event?: TimedEvent; text: string; instruction: string };

/** The writes of the list; each toasts its outcome and reads the list again, failed or not. */
export function useTimedWrites() {
  const client = useQueryClient();
  const refresh = () => void client.invalidateQueries({ queryKey: ['timed'] });
  // The create agentd may have taken without the page hearing back: its sent body and key, until a save succeeds.
  const unsaved = useRef<{ body: string; key: string } | null>(null);
  const [busy, setBusy] = useState<readonly string[]>([]);
  const run = async <T,>(op: () => Promise<T>, done: string, failed = errMsg): Promise<T | null> => {
    try {
      const r = await op();
      toast(done);
      return r;
    } catch (e) {
      toast(failed(e), { severity: 'danger' });
      return null;
    } finally {
      refresh();
    }
  };
  // One write of this kind at a time for each entry: its key is off meanwhile.
  const once = async (id: string, write: () => Promise<unknown>) => {
    setBusy((b) => [...b, id]);
    await write();
    setBusy((b) => b.filter((x) => x !== id));
  };
  const remove = (e: Timed) => del(`/timed/${seg(e.id)}`);
  return {
    toggle: (e: Timed, on: boolean) => run(() => put(`/timed/${seg(e.id)}`, { state: on ? 'on' : 'off' }), i18next.t(on ? 'tasks:schedules.enabled' : 'tasks:schedules.paused', { title: e.text })),
    runNow: (e: Timed) => once(e.id, () => run(() => post(`/timed/${seg(e.id)}/run`, {}), i18next.t('tasks:schedules.started', { title: e.text }))),
    busy: (id: string) => busy.includes(id),
    remove: (e: Timed) => run(() => remove(e), i18next.t('tasks:schedules.deleted', { title: e.text })),
    /** 取消 of a reminder. */
    cancel: (e: Timed) =>
      once(e.id, () =>
        run(() => remove(e), i18next.t('tasks:reminders.cancelled', { text: e.text }), (err) =>
          err instanceof AgentdCallError && err.code === 'unknown_timed'
            ? i18next.t('tasks:reminders.cancelGone', { text: e.text })
            : i18next.t('tasks:reminders.cancelFailed', { text: e.text, reason: errMsg(err).replace(/[。.]+$/, '') }))),
    /** Resolves with the entry's id; null when it failed. */
    save: async (id: string | null, body: TimedPayload) => {
      const create = async () => {
        // agentd answers a resent key with its first reply, so a create it did take is not made twice.
        const sent = { ...body, does: 'work' };
        const text = JSON.stringify(sent);
        if (unsaved.current?.body !== text) unsaved.current = { body: text, key: crypto.randomUUID() };
        const headers = { 'Idempotency-Key': unsaved.current.key };
        const send = () => post<TimedEntryResponse>('/timed', sent, headers);
        let r: TimedEntryResponse;
        try {
          r = await send();
        } catch (e) {
          if (!(e instanceof AgentdCallError && e.code === 'offline')) throw e;
          r = await send();
        }
        unsaved.current = null;
        return r;
      };
      const r = await run(
        () => (id ? put<TimedEntryResponse>(`/timed/${seg(id)}`, body) : create()),
        i18next.t(id ? 'tasks:schedules.updated' : 'tasks:schedules.created', { title: body.text }),
      );
      return r ? r.entry.id : null;
    },
  };
}

/** The coding tool a session-done trigger waits on, by name; any tool when none is picked. */
export const toolLabel = (target: 'claude' | 'codex' | null | undefined) => (target === 'codex' ? 'Codex' : target === 'claude' ? 'Claude Code' : i18next.t('tasks:form.agentTool'));

const WORKDAYS = '1,2,3,4,5';

/** 「每个工作日 18:30」「每周一、三 09:00」「Codex │ app 会话结束后」; null for one that comes once, at its time. */
export function timeText({ clock, days, event }: Pick<Timed, 'clock' | 'days' | 'event'>): string | null {
  if (event?.kind === 'approval_waiting') return i18next.t('tasks:reminders.approvalWaiting', { minutes: event.minutes });
  if (event) {
    const tool = toolLabel(event.agent);
    return event.project ? i18next.t('tasks:schedules.trigger.sessionDoneIn', { tool, project: event.project }) : i18next.t('tasks:schedules.trigger.sessionDone', { tool });
  }
  if (!clock || !days) return null;
  if (days.join() === WORKDAYS) return i18next.t('tasks:schedules.trigger.workdays', { time: clock });
  if (days.length === 7) return i18next.t('tasks:schedules.trigger.everyDay', { time: clock });
  return i18next.t('tasks:schedules.trigger.days', { days: days.map(weekdayLabel).join(i18next.t('tasks:schedules.trigger.daySep')), time: clock });
}

/** When a reminder goes off: 「今天 15:00」, with 「每个工作日 15:00」 for a repeating one, or the event it waits for. */
export const reminderWhen = (e: Timed, now: number): string =>
  [e.state === 'off' ? i18next.t('common:status.paused') : e.at !== null && dayText(e.at * 1000, now), timeText(e)].filter(Boolean).join(' · ');

/** 「今天」「明天」「昨天」「11.18 周三」. */
export function dayName(ms: number, now: number): string {
  const diff = Math.round((localMidnight(ms) - localMidnight(now)) / DAY);
  const d = new Date(ms);
  return diff === 0 ? i18next.t('tasks:schedules.day.today')
    : diff === 1 ? i18next.t('tasks:schedules.day.tomorrow')
    : diff === -1 ? i18next.t('tasks:schedules.day.yesterday')
    : i18next.t('tasks:schedules.day.date', { month: d.getMonth() + 1, day: d.getDate(), weekday: weekdayLabel(d.getDay() || 7) });
}

/** 「今天 18:30」「明天 09:00」「11.18 周三 09:26」. */
export const dayText = (ms: number, now: number) => i18next.t('tasks:schedules.day.at', { day: dayName(ms, now), time: formatClock(ms) });

/** 「4 小时 16 分」 from minutes, rounded. */
export function spanText(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return i18next.t('tasks:schedules.span.minutes', { count: m });
  const h = Math.floor(m / 60);
  return m % 60 ? i18next.t('tasks:schedules.span.hoursMinutes', { hours: h, minutes: m % 60 }) : i18next.t('tasks:schedules.span.hours', { count: h });
}

/** The next `at` (HH:MM) on one of `days` after `now`. */
export function nextRun(at: string, days: readonly number[], now: number): number | null {
  const [h = 0, m = 0] = at.split(':').map(Number);
  for (let k = 0; k < 8; k += 1) {
    const d = new Date(now);
    d.setDate(d.getDate() + k);
    d.setHours(h, m, 0, 0);
    if (days.includes(d.getDay() || 7) && d.getTime() > now) return d.getTime();
  }
  return null;
}
