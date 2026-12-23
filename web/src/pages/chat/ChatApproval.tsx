import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { post, seg } from '../../bridge/agentd';
import type { Question } from '../../domain';
import { ApprovalCard, roleView } from '../../features/approval';
import { toast } from '../../shell/toast';
import { reasonOf } from './reasons';
import styles from './Messages.module.css';

/** A role approval her reply waits on; `onDone` reads the topic's requests again. */
export function ChatApproval({ item, onDone }: { item: Question; onDone: () => void }) {
  const { t } = useTranslation('chat');
  const [busy, setBusy] = useState(false);
  const view = roleView(item);
  return (
    <div className={styles.msg} data-kind="asks">
      <ApprovalCard
        view={view}
        busy={busy}
        onDecide={(verdict) => {
          const { expected_version, answers } = view.action(verdict);
          setBusy(true);
          void post(`/agent/interactions/${seg(item.id)}/answer`, { expected_version, answers })
            .catch((e: unknown) => toast(t('actions.decideFailed', { reason: reasonOf(e) }), { severity: 'danger' }))
            .finally(() => {
              setBusy(false);
              onDone();
            });
        }}
      />
    </div>
  );
}
