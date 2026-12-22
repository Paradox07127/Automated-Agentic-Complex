import { useCallback, useRef, useState } from 'react';
import { isConflict } from '../../bridge/agentd';
import type { Approval, PendingItem, Question } from '../../domain';
import { answer, decide } from '../../features/approval/decide';
import PROTOCOL from '../../features/approval/protocolWords.json';
import i18next from '../../i18n';
import type { PushToast } from '../../shell/toast';
import { errText } from '../../features/error';

/** Receipt of the last decision taken here; the focus item has already moved on. */
export interface DecidedReceipt {
  id: string;
  title: string;
  text: string;
  at: number;
}

/** agentd's option label of a character approval (interactions.py APPROVAL_OPTIONS), sent as it is. */
export type AnswerWord = (typeof PROTOCOL.answers)[keyof typeof PROTOCOL.answers];

type Failing = 'decide' | 'answer';

const decisionText = (d: 'allow' | 'deny' | 'allow_session') =>
  i18next.t(d === 'allow' ? 'overview:act.approved' : d === 'allow_session' ? 'overview:act.approvedSession' : 'overview:act.denied');
const answerText = (label: AnswerWord) =>
  i18next.t(label === PROTOCOL.answers.allow ? 'overview:act.allowed' : label === PROTOCOL.answers.allow_session ? 'overview:act.allowedChat' : 'overview:act.denied');

/** Local state and agentd calls behind every overview button; each one lands somewhere visible. */
export function useOverviewActions(now: number, toast: PushToast, refetch: () => void) {
  const [decided, setDecided] = useState<Record<string, DecidedReceipt>>({});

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

  return { decided, onApprove, onAnswer, onReply };
}
