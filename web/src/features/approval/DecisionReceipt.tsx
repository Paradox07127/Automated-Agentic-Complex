import { useTranslation } from 'react-i18next';
import type { ApprovalOutcome } from '../../domain';
import { Btn } from '../../ui';
import type { ApprovalOrigin } from './approvalView';
import styles from './DecisionReceipt.module.css';

/** 超时回执：写后果，hook 审批加「去终端」。 */
export interface DecisionReceiptProps {
  /** 回执 */
  outcome: ApprovalOutcome & { kind: 'expired' };
  /** 去终端；只有智能体工具的 hook 审批有 */
  onGoTerminal?: () => void;
  /** 卡从哪来：hook 超时后工具回到自己终端里的确认框；自有会话和派活卡没有终端可去 */
  origin: ApprovalOrigin;
  /** 超时后果，写在「后果：」后 */
  note: string;
}

export function DecisionReceipt({ outcome, onGoTerminal, origin, note }: DecisionReceiptProps) {
  const { t } = useTranslation('features');
  const hook = origin === 'hook';
  return (
    <div data-stub="DecisionReceipt" className={styles.root} data-kind={outcome.kind} role="status">
      <div className={styles.line}>
        <span className={styles.mark} aria-hidden="true" />
        <span>{hook ? t('approval.receipt.expiredHook') : t('approval.receipt.expired')}</span>
      </div>
      <p className={styles.note}>
        {t('approval.receipt.consequence', { note })}
        {hook && <> <span className={styles.unverified}>{t('shared.unverified')}</span></>}
      </p>
      {hook && (
        // Wrapped so the grid does not stretch the link across the card.
        <span>
          <Btn variant="link" disabled={!onGoTerminal} disabledReason={t('approval.noSession')} onClick={onGoTerminal}>
            {t('approval.receipt.goTerminal')}
          </Btn>
        </span>
      )}
    </div>
  );
}
