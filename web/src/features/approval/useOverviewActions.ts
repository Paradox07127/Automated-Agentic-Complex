import { useCallback, useRef, useState } from 'react';
import { versionOf, type Approval, type PendingItem, type Question } from '../../domain';
import { answer, decide } from './decide';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { explain, isConflict } from '../../domain/errorText';

/** A lasting yes to a program outlives the session, so it is not called one for this session. */
const decisionText = (d: 'allow' | 'deny' | 'allow_session', item: Approval) =>
  i18next.t(d === 'deny' ? 'overview:act.denied' : d === 'allow_session' && item.session_scope?.kind !== 'pilot' ? 'overview:act.approvedSession' : 'overview:act.approved');

export function useOverviewActions(refetch: () => void) {
  const [decided, setDecided] = useState<Readonly<Record<string, true>>>({});

  const fail = useCallback(
    (id: 'decide' | 'answer') => (e: unknown) => {
      const what = i18next.t(`overview:act.what.${id}`);
      if (isConflict(e)) {
        toast(i18next.t('overview:act.conflict', { what }), { severity: 'warning' });
        refetch();
        return;
      }
      toast(i18next.t('overview:act.failed', { what, reason: explain(e).text }), { severity: 'danger' });
    },
    [refetch],
  );

  const settle = useCallback(
    (item: PendingItem, text: string) => {
      setDecided((d) => ({ ...d, [versionOf(item)]: true }));
      toast(i18next.t('overview:act.line', { text, title: item.title }), { severity: 'success' });
    },
    [],
  );

  // Requests with a decision out: a second press on one sends nothing until agentd has answered the first.
  const out = useRef(new Set<string>());
  const once = useCallback((id: string, send: () => Promise<void>): Promise<void> => {
    if (out.current.has(id)) return Promise.resolve();
    out.current.add(id);
    return send().finally(() => out.current.delete(id));
  }, []);

  const onApprove = useCallback(
    (item: Approval, decision: 'allow' | 'deny' | 'allow_session', mode?: string, reason?: string) =>
      once(item.id, () =>
        decide(item, decision, mode, reason)
          .then(() => settle(item, decisionText(decision, item)))
          .catch(fail('decide')),
      ),
    [once, settle, fail],
  );

  const onReply = useCallback(
    (item: Question, answers: Record<string, string[]>) =>
      once(item.id, () => answer(item, answers).then(() => settle(item, i18next.t('overview:act.answered'))).catch(fail('answer'))),
    [once, settle, fail],
  );

  return { decided, onApprove, onReply };
}
