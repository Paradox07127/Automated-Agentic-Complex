// 定时 tab's 提醒: the reminders not yet due (GET /commitments?state=armed), what each row says, and 取消.
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AgentdCallError, get, post, seg } from '../../bridge/agentd';
import type { CommitmentsResponse } from '../../bridge/agentd-routes.generated';
import { failureText } from '../../domain/errorText';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import i18next from '../../i18n';
import type { DemoState } from '../../shell/demo';
import { toast } from '../../shell/toast';
import { dayText, toolLabel, triggerText } from './schedules';

export type WireCommitment = CommitmentsResponse['commitments'][number];

/** One sentence for a failed call; a rejection that never reached agentd reads as not sent. */
const failText = (e: unknown) => failureText(e instanceof AgentdCallError ? e : { status: 0 }).text;

export function useReminders(state: DemoState | null, enabled: boolean) {
  return useQuery<WireCommitment[], Error>({
    queryKey: ['reminders', state],
    enabled: enabled && state !== 'loading',
    queryFn: async () => {
      if (state === 'empty') return [];
      const res = await get<CommitmentsResponse>('/commitments?state=armed').catch((e: unknown) => {
        throw new Error(failText(e), { cause: e });
      });
      return res.commitments.filter((c) => c.state === 'armed');
    },
  });
}

/** When it goes off: 「今天 15:00」, with 「每个工作日 15:00」 for a repeating one, or the event it waits for. */
export function reminderWhen(c: WireCommitment, now: number): string {
  if (c.due_at === null) {
    if (c.trigger?.kind === 'approval_waiting') return i18next.t('tasks:reminders.approvalWaiting', { minutes: c.trigger.minutes });
    const agent = c.trigger?.agent;
    return i18next.t('tasks:schedules.trigger.sessionDone', { tool: toolLabel(agent === 'claude' || agent === 'codex' ? agent : null) });
  }
  const at = dayText(c.due_at * 1000, now);
  if (!c.repeat) return at;
  return `${at} · ${triggerText({ kind: 'daily', at: formatClock((c.series_at ?? c.due_at) * 1000), weekdays: c.repeat === 'weekdays' ? [1, 2, 3, 4, 5] : [1, 2, 3, 4, 5, 6, 7] })}`;
}

/** 取消: POST /commitments/{id}/cancel, then the row leaves the list; each outcome is a toast. */
export function useReminderCancel(state: DemoState | null) {
  const client = useQueryClient();
  const [busy, setBusy] = useState<readonly string[]>([]);
  const cancel = async (c: WireCommitment) => {
    setBusy((b) => [...b, c.id]);
    try {
      await post(`/commitments/${seg(c.id)}/cancel`);
      client.setQueryData<WireCommitment[]>(['reminders', state], (l) => l?.filter((x) => x.id !== c.id));
      toast(i18next.t('tasks:reminders.cancelled', { text: c.text }));
    } catch (e) {
      // 409: it went off or was settled meanwhile; 404: it was deleted. Either way the list on screen is stale.
      const gone = e instanceof AgentdCallError && (e.code === 'illegal_transition' || e.code === 'unknown_commitment');
      if (gone) void client.invalidateQueries({ queryKey: ['reminders'] });
      const text = gone
        ? i18next.t('tasks:reminders.cancelGone', { text: c.text })
        : i18next.t('tasks:reminders.cancelFailed', { text: c.text, reason: failText(e).replace(/[。.]+$/, '') });
      toast(text, { severity: 'danger' });
    } finally {
      setBusy((b) => b.filter((id) => id !== c.id));
    }
  };
  return { cancel, busy: (id: string) => busy.includes(id) };
}
