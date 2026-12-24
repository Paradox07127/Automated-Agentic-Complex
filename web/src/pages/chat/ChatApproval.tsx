import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Approval } from '../../domain';
import { ApprovalCard } from '../../features/approval';
import { decide } from '../../features/approval/decide';
import { toast } from '../../shell/toast';
import { reasonOf } from './reasons';
import styles from './Messages.module.css';

/** An approval her reply waits on; `onDone` reads the topic's requests again. */
export function ChatApproval({ item, onDone }: { item: Approval; onDone: () => void }) {
  const { t } = useTranslation('chat');
  const [busy, setBusy] = useState(false);
  return (
    <div className={styles.msg} data-kind="asks">
      <ApprovalCard
        approval={item}
        busy={busy}
        onDecide={(verdict, mode, reason) => {
          setBusy(true);
          void decide(item, verdict, mode, reason)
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
