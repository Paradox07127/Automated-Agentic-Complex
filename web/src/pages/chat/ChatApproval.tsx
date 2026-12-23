import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { post, seg } from '../../bridge/agentd';
import type { Question } from '../../domain';
import { ApprovalCard, approvalView } from '../../features/approval';
import { toast } from '../../shell/toast';
import { reasonOf } from './reasons';
import styles from './Messages.module.css';

/** A role approval her reply waits on, decided here with the desktop bubble's card and answer request; agentd then drops
 *  it from both. `onDone` reads the topic's requests again. */
export function ChatApproval({ item, onDone }: { item: Question & { interaction_kind: 'approval' }; onDone: () => void }) {
  const { t } = useTranslation('chat');
  const [busy, setBusy] = useState(false);
  const view = { ...approvalView({ id: item.id, kind: 'question', at: item.since, item }), extra: [] };
  const decide = (verdict: 'allow' | 'deny' | 'allow_session') => {
    const a = view.action(verdict);
    if (a?.type !== 'answer') return;
    setBusy(true);
    void post(`/agent/interactions/${seg(a.id)}/answer`, { expected_version: a.expected_version, answers: a.answers })
      .catch((e: unknown) => toast(t('actions.decideFailed', { reason: reasonOf(e) }), { severity: 'danger' }))
      .finally(() => {
        setBusy(false);
        onDone();
      });
  };
  return (
    <div className={styles.msg} data-kind="asks">
      <ApprovalCard view={view} busy={busy} onDecide={(v) => decide(v)} />
    </div>
  );
}
