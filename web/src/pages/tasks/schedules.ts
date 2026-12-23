// 定时 tab data: GET /schedules and its writes, the scopes and conversations a task can use, and the trigger wording.
import { useCallback, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AgentdCallError, del, get, post, put, seg } from '../../bridge/agentd';
import type { AgentScopesResponse, ScheduleResponse, SchedulesResponse } from '../../bridge/agentd-routes.generated';
import { appNow } from '../../bridge/clock';
import { readConversations } from '../../data/conversations';
import { failureText } from '../../domain/errorText';
import { localMidnight } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { fromSchedule, weekdayLabel, type Schedule, type ScheduleTrigger, type WireSchedule } from '../../domain/schedules';
import i18next from '../../i18n';
import type { DemoState } from '../../shell/demo';
import type { PushToast } from '../../shell/toast';
import { scopeLive } from '../settings/wire';

/** Why a schedule could not run or be saved, for the codes that name a fix. */
export function scheduleError(code: string | null): string | null {
  switch (code) {
    case 'scope_expired':
    case 'scope_revoked':
    case 'unknown_scope':
    case 'scope_changed':
    case 'schedule_conversation_unavailable':
      return i18next.t(`tasks:schedules.error.${code}`);
    default: return null;
  }
}

function scheduleErrMsg(e: unknown): string {
  if (e instanceof AgentdCallError) return scheduleError(e.code) ?? failureText(e).text;
  if (e instanceof Error && e.message) return e.message;
  return i18next.t('tasks:schedules.failedRetry');
}

export function useSchedules(state: DemoState | null, enabled: boolean) {
  return useQuery<Schedule[], Error>({
    queryKey: ['schedules', state],
    enabled: enabled && state !== 'loading',
    queryFn: async () => {
      if (state === 'empty') return [];
      const res = await get<SchedulesResponse>(`/schedules${!window.agenticComplex && state === 'error' ? '?fail=1' : ''}`).catch((e: unknown) => {
        throw new Error(scheduleErrMsg(e), { cause: e });
      });
      return res.schedules.map(fromSchedule);
    },
  });
}

export interface Choice {
  id: string;
  label: string;
}

/** Scopes still in force at `now` (the page clock) and conversations not archived: what a task or schedule may read and report to; a part whose read failed is null. */
export function useContextOptions(enabled: boolean, now: number) {
  const inForce = useCallback(
    <T extends { scopes: Array<{ expires: number | null }> | null }>(d: T): T => ({ ...d, scopes: d.scopes && d.scopes.filter((s) => s.expires === null || s.expires > now) }),
    [now],
  );
  return useQuery({
    queryKey: ['schedule-context-options'],
    queryFn: async () => {
      const [scopes, conversations] = await Promise.allSettled([
        get<AgentScopesResponse>('/agent/scopes'),
        readConversations(),
      ]);
      return {
        scopes:
          scopes.status === 'fulfilled'
            ? scopes.value.scopes
                .filter((s) => scopeLive(s, appNow()))
                .map((s): Choice & { expires: number | null } => ({ id: s.scope_id, label: [...s.roots, ...(s.files ?? [])].map((e) => e.path).join(i18next.t('features:shared.listSep')) || s.output.path, expires: s.expires_at === null ? null : s.expires_at * 1000 }))
            : null,
        conversations:
          conversations.status === 'fulfilled'
            ? conversations.value.conversations.filter((c) => !c.archived).map((c): Choice => ({ id: c.id, label: c.title || i18next.t('tasks:schedules.untitledConv') }))
            : null,
      };
    },
    enabled,
    staleTime: 30_000,
    select: inForce,
  });
}

export interface SchedulePayload {
  title: string;
  instruction: string;
  trigger: ScheduleTrigger;
  scope_id: string | null;
  conversation_id: string | null;
}

/** PUT enabled, POST run, DELETE, POST / PUT a schedule; each toasts its outcome and reads the list again, failed or not. */
export function useScheduleWrites(push: PushToast) {
  const client = useQueryClient();
  const refresh = () => void client.invalidateQueries({ queryKey: ['schedules'] });
  // Each run request claims a fresh occurrence, so one schedule has at most one on its way.
  const sending = useRef(new Set<string>());
  // The create agentd may have taken without the page hearing back: its sent body and key, until a save succeeds.
  const unsaved = useRef<{ body: string; key: string } | null>(null);
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  const run = async <T,>(op: () => Promise<T>, done: string): Promise<T | null> => {
    try {
      const r = await op();
      push(done);
      return r;
    } catch (e) {
      push(scheduleErrMsg(e), { severity: 'danger' });
      return null;
    } finally {
      refresh();
    }
  };
  const runNow = async (s: Schedule) => {
    const id = s.schedule_id;
    if (sending.current.has(id)) return null;
    sending.current.add(id);
    setRunning(new Set(sending.current));
    try {
      return await run(() => post(`/schedules/${seg(id)}/run`, {}), i18next.t('tasks:schedules.started', { title: s.title }));
    } finally {
      sending.current.delete(id);
      setRunning(new Set(sending.current));
    }
  };
  return {
    toggle: (s: Schedule, on: boolean) => run(() => put(`/schedules/${seg(s.schedule_id)}`, { enabled: on }), i18next.t(on ? 'tasks:schedules.enabled' : 'tasks:schedules.paused', { title: s.title })),
    runNow,
    running: (id: string) => running.has(id),
    remove: (s: Schedule) => run(() => del(`/schedules/${seg(s.schedule_id)}`), i18next.t('tasks:schedules.deleted', { title: s.title })),
    /** Resolves with the schedule's id; null when it failed. */
    save: async (id: string | null, body: SchedulePayload) => {
      const create = async () => {
        // agentd answers a resent key with its first reply, so a create it did take is not made twice.
        const sent = { ...body, enabled: true };
        const text = JSON.stringify(sent);
        if (unsaved.current?.body !== text) unsaved.current = { body: text, key: crypto.randomUUID() };
        const headers = { 'Idempotency-Key': unsaved.current.key };
        const send = () => post<ScheduleResponse>('/schedules', sent, headers);
        let r: { schedule: WireSchedule };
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
        () => (id ? put<ScheduleResponse>(`/schedules/${seg(id)}`, body) : create()),
        i18next.t(id ? 'tasks:schedules.updated' : 'tasks:schedules.created', { title: body.title }),
      );
      return r ? r.schedule.schedule_id : null;
    },
  };
}

/** The coding tool a session-done trigger waits on, by name; any tool when none is picked. */
export const toolLabel = (target: 'claude' | 'codex' | null) => (target === 'codex' ? 'Codex' : target === 'claude' ? 'Claude Code' : i18next.t('tasks:form.agentTool'));

const WORKDAYS = '1,2,3,4,5';

/** 「每个工作日 18:30」「每周一、三 09:00」「Codex │ app 会话结束后」. */
export function triggerText(t: ScheduleTrigger): string {
  if (t.kind === 'daily') {
    const days = [...new Set(t.weekdays)].sort((a, b) => a - b);
    if (days.join() === WORKDAYS) return i18next.t('tasks:schedules.trigger.workdays', { time: t.at });
    if (days.length === 7) return i18next.t('tasks:schedules.trigger.everyDay', { time: t.at });
    return i18next.t('tasks:schedules.trigger.days', { days: days.map(weekdayLabel).join(i18next.t('tasks:schedules.trigger.daySep')), time: t.at });
  }
  if (t.kind === 'weekly') return i18next.t('tasks:schedules.trigger.days', { days: weekdayLabel(t.weekday), time: t.at });
  const tool = toolLabel(t.target);
  return t.project ? i18next.t('tasks:schedules.trigger.sessionDoneIn', { tool, project: t.project }) : i18next.t('tasks:schedules.trigger.sessionDone', { tool });
}

const DAY = 86_400_000;

/** 「今天 18:30」「明天 09:00」「昨天 18:30」「11.18 周三 09:26」. */
export function dayText(ms: number, now: number): string {
  const diff = Math.round((localMidnight(ms) - localMidnight(now)) / DAY);
  const d = new Date(ms);
  const day =
    diff === 0 ? i18next.t('tasks:schedules.day.today')
    : diff === 1 ? i18next.t('tasks:schedules.day.tomorrow')
    : diff === -1 ? i18next.t('tasks:schedules.day.yesterday')
    : i18next.t('tasks:schedules.day.date', { month: d.getMonth() + 1, day: d.getDate(), weekday: weekdayLabel(d.getDay() || 7) });
  return i18next.t('tasks:schedules.day.at', { day, time: formatClock(ms) });
}

/** 「4 小时 16 分」 from minutes, rounded. */
export function spanText(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return i18next.t('tasks:schedules.span.minutes', { count: m });
  const h = Math.floor(m / 60);
  return m % 60 ? i18next.t('tasks:schedules.span.hoursMinutes', { hours: h, minutes: m % 60 }) : i18next.t('tasks:schedules.span.hours', { count: h });
}

/** Next run of a draft trigger from `now`; null when no day is picked. */
export function nextRun(t: ScheduleTrigger, now: number): number | null {
  if (t.kind === 'session_done') return null;
  const [h = 0, m = 0] = t.at.split(':').map(Number);
  const days = t.kind === 'weekly' ? [t.weekday] : t.weekdays;
  for (let k = 0; k < 8; k += 1) {
    const d = new Date(now);
    d.setDate(d.getDate() + k);
    d.setHours(h, m, 0, 0);
    if (days.includes(d.getDay() || 7) && d.getTime() > now) return d.getTime();
  }
  return null;
}
