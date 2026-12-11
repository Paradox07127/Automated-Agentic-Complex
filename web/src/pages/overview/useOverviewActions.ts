import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { isConflict, post, put, seg } from '../../bridge/agentd';
import { completeReminder, snoozeReminder } from '../../data/reminders';
import { refreshRuntime } from '../../data/runtime';
import { isoToMsOrNull, meeting, paused, quiet, type Approval, type PendingItem, type Question, type Session } from '../../domain';
import { answer, decide } from '../../features/approval/decide';
import PROTOCOL from '../../features/approval/protocolWords.json';
import i18next from '../../i18n';
import type { PushToast } from '../../shell/toast';
import { errText } from '../../features/error';
import type { OverviewSnapshot, Pause, Reminder } from './load';
import type { Go } from './nav';
import type { DecidedReceipt } from './PendingSection';
import type { WireCommitment } from './wire';

export type PauseKind = 'observe' | 'quiet' | 'meeting';

/** agentd's option label of a character approval (interactions.py APPROVAL_OPTIONS), sent as it is. */
export type AnswerWord = (typeof PROTOCOL.answers)[keyof typeof PROTOCOL.answers];

type Failing = 'decide' | 'answer' | 'seen' | 'jump' | 'snooze' | 'complete' | 'cancel' | 'pause' | 'resume' | 'copy' | 'terminal' | 'recheck';

const decisionText = (d: 'allow' | 'deny' | 'allow_session') =>
  i18next.t(d === 'allow' ? 'overview:act.approved' : d === 'allow_session' ? 'overview:act.approvedSession' : 'overview:act.denied');
const answerText = (label: AnswerWord) =>
  i18next.t(label === PROTOCOL.answers.allow ? 'overview:act.allowed' : label === PROTOCOL.answers.allow_session ? 'overview:act.allowedChat' : 'overview:act.denied');
const NO_PAUSE: Pause = { paused_until: null, quiet_until: null, meeting: false };

/** Next 07:00 local after `now`: 「安静到明早」. */
export function nextMorning(now: number): number {
  const d = new Date(now);
  d.setHours(7, 0, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** Local state and agentd calls behind every overview button; each one lands somewhere visible. */
export function useOverviewActions(snap: OverviewSnapshot | undefined, now: number, go: Go, toast: PushToast, refetch: () => void) {
  const [decided, setDecided] = useState<Record<string, DecidedReceipt>>({});
  const [last, setLast] = useState<DecidedReceipt | null>(null);
  const [gone, setGone] = useState<Record<string, true>>({});
  const [pause, setPause] = useState<Pause>(NO_PAUSE);
  const qc = useQueryClient();

  // Only a new `/state` read resets the local pause; the page's other reads leave it alone.
  const read = snap?.pause;
  useEffect(() => {
    if (read !== undefined) setPause(read ?? NO_PAUSE);
  }, [read]);

  const fail = useCallback(
    (id: Failing) => (e: unknown) => {
      const what = i18next.t(`overview:act.what.${id}`);
      if (isConflict(e)) {
        toast(i18next.t('overview:act.conflict', { what }), { severity: 'warning' });
        refetch();
        return;
      }
      toast(i18next.t('overview:act.failed', { what, reason: errText(e) }), { severity: 'danger', persistent: true });
    },
    [toast, refetch],
  );

  const carryOn = useCallback(
    (resume: () => Promise<void>) =>
      resume()
        .then(() => {
          toast(i18next.t('chat:actions.resumed'));
          refetch();
        })
        .catch((e: unknown) => {
          toast(i18next.t('chat:actions.failed', { what: i18next.t('chat:actions.resumeFailed'), reason: errText(e) }), { severity: 'danger', persistent: true });
          if (isConflict(e)) refetch();
        }),
    [toast, refetch],
  );

  /** `resume`: the answer waits for 继续, offered on the line. */
  const settle = useCallback(
    (item: PendingItem, text: string, resume?: () => Promise<void>) => {
      const r = { id: item.id, title: item.title, text, at: now };
      setDecided((d) => ({ ...d, [item.id]: r }));
      setLast(r);
      const action = resume ? { action: { label: i18next.t('common:actions.continue'), onClick: () => void carryOn(resume) } } : {};
      toast(i18next.t('overview:act.line', { text, title: item.title }), { severity: 'success', ...action });
    },
    [now, toast, carryOn],
  );

  // Requests with a decision out: a second press on one sends nothing until agentd has answered the first.
  const out = useRef(new Set<string>());
  const once = useCallback((id: string, send: () => Promise<void>): Promise<void> => {
    if (out.current.has(id)) return Promise.resolve();
    out.current.add(id);
    return send().finally(() => out.current.delete(id));
  }, []);

  /** `mode` only goes with a dispatch card. */
  const onApprove = useCallback(
    (item: Approval, decision: 'allow' | 'deny' | 'allow_session', mode?: string, reason?: string) =>
      once(item.id, () =>
        decide(item, decision, mode, reason)
          .then(() => settle(item, decisionText(decision)))
          .catch(fail('decide')),
      ),
    [once, settle, fail],
  );

  /** A character approval (interaction kind approval) is answered with the label of its only question. */
  const onAnswer = useCallback(
    (item: Question, label: AnswerWord) => {
      const q = item.questions[0];
      if (!q) return Promise.resolve();
      return once(item.id, () =>
        answer(item, { [q.id]: [label] })
          .then(({ resume }) => settle(item, answerText(label), resume))
          .catch(fail('decide')),
      );
    },
    [once, settle, fail],
  );

  /** A question answered on the 01 card. */
  const onReply = useCallback(
    (item: Question, answers: Record<string, string[]>) => {
      return once(item.id, () =>
        answer(item, answers)
          .then(({ resume }) => settle(item, i18next.t('overview:act.answered'), resume))
          .catch(fail('answer')),
      );
    },
    [once, settle, fail],
  );

  const onJumpSession = useCallback(
    (s: Session) => {
      getBridge()
        .open.jumpToSession(s.id)
        .then(() => {
          void post('/desktop/sessions/seen', { session_id: s.id }).catch(fail('seen'));
          toast(i18next.t('overview:act.jumped', { agent: s.agent, title: s.title }));
        })
        .catch(fail('jump'));
    },
    [toast, fail],
  );

  const reminderDone = useCallback(
    (r: Reminder, text: string) => () => {
      setGone((g) => ({ ...g, [r.id]: true }));
      toast(i18next.t('overview:act.line', { text, title: r.title }));
    },
    [toast],
  );
  const onSnooze = useCallback(
    (r: Reminder, minutes: 10 | 60) => {
      snoozeReminder(r.id, minutes).then(reminderDone(r, i18next.t('overview:act.snoozed', { count: minutes }))).catch(fail('snooze'));
    },
    [reminderDone, fail],
  );
  const onComplete = useCallback(
    (r: Reminder) => {
      completeReminder(r.id).then(reminderDone(r, i18next.t('common:status.completed'))).catch(fail('complete'));
    },
    [reminderDone, fail],
  );
  const onCancel = useCallback(
    (r: Reminder) => {
      post<{ commitment: WireCommitment }>(`/commitments/${seg(r.id)}/cancel`).then(reminderDone(r, i18next.t('overview:act.canceled'))).catch(fail('cancel'));
    },
    [reminderDone, fail],
  );

  /** `minutes` is the length; 「到明早」 passes null and ends at the next 07:00. */
  const onPause = useCallback(
    (kind: PauseKind, minutes: number | null) => {
      let req: Promise<void>;
      if (kind === 'observe') {
        req = put<{ paused_until: string | null }>('/observation/paused', paused(minutes ?? 60)).then((r) => {
          setPause((p) => ({ ...p, paused_until: isoToMsOrNull(r.paused_until) }));
          toast(i18next.t('overview:act.observePaused'));
        });
      } else if (kind === 'quiet') {
        req = put<{ quiet_until: string | null }>('/observation/quiet', quiet(minutes == null ? nextMorning(now) : now + minutes * 60_000)).then((r) => {
          setPause((p) => ({ ...p, quiet_until: isoToMsOrNull(r.quiet_until) }));
          toast(i18next.t('overview:act.quietOn'));
        });
      } else {
        req = put<{ meeting: boolean }>('/observation/meeting', meeting(true)).then((r) => {
          setPause((p) => ({ ...p, meeting: r.meeting }));
          toast(i18next.t('overview:act.meetingOn'));
        });
      }
      req.catch(fail('pause'));
    },
    [now, toast, fail],
  );

  const onResume = useCallback(
    (kind: PauseKind) => {
      let req: Promise<unknown>;
      if (kind === 'observe') req = put('/observation/paused', paused(0)).then(() => setPause((p) => ({ ...p, paused_until: null })));
      else if (kind === 'quiet') req = put('/observation/quiet', quiet(null)).then(() => setPause((p) => ({ ...p, quiet_until: null })));
      else req = put('/observation/meeting', meeting(false)).then(() => setPause((p) => ({ ...p, meeting: false })));
      req.then(() => toast(i18next.t(kind === 'observe' ? 'overview:act.observeResumed' : 'overview:act.quietOff'))).catch(fail('resume'));
    },
    [toast, fail],
  );

  const onKernel = useCallback(
    (action: 'copy' | 'terminal' | 'switch' | 'recheck', value?: string) => {
      if (action === 'copy' && value) {
        getBridge().clipboard.writeText(value).then(() => toast(i18next.t('overview:act.copied', { value }))).catch(fail('copy'));
      } else if (action === 'terminal' && value) {
        getBridge()
          .open.runInTerminal(value)
          .then(() => toast(i18next.t('overview:act.ranInTerminal', { value })))
          .catch(fail('terminal'));
      } else if (action === 'switch') {
        go({ page: 'settings', group: 'kernel' });
      } else if (action === 'recheck') {
        refreshRuntime(qc)
          .then(() => toast(i18next.t('overview:act.rechecked')))
          .catch(fail('recheck'));
      }
    },
    [toast, fail, go, qc],
  );

  return { decided, setDecided, last, setLast, gone, pause, onApprove, onAnswer, onReply, onJumpSession, onSnooze, onComplete, onCancel, onPause, onResume, onKernel };
}
