import { useTranslation } from 'react-i18next';
import { formatClock, type ApprovalOutcome } from '../../domain';
import { Btn } from '../../ui';
import { expiredNote, receiptText, type ApprovalOrigin } from './approvalView';
import styles from './DecisionReceipt.module.css';

/** 决定回执：已批准 / 已拒绝 / 已超时写后果加「去终端」/ 没送达 / 被别处处理「已在终端批准 · hh:mm」。 */
export interface DecisionReceiptProps {
  /** 回执 */
  outcome: ApprovalOutcome;
  /** 发起方，例如「Codex」，用在超时后果里 */
  agent?: string;
  /** 去终端；只有智能体工具的 hook 审批有 */
  onGoTerminal?: () => void;
  /** 卡从哪来：hook 超时后工具回到自己终端里的确认框；自有会话和派活卡没有终端可去 */
  origin: ApprovalOrigin;
  /** 超时后果；给了就替代按 origin 和 agent 拼的那句 */
  note?: string;
}

export function DecisionReceipt({ outcome, agent, onGoTerminal, origin, note }: DecisionReceiptProps) {
  const { t } = useTranslation('features');
  const { kind } = outcome;
  const hook = origin === 'hook';
  const label = kind === 'expired' && hook ? t('approval.receipt.expiredHook') : kind === 'failed' || kind === 'expired' ? t(`approval.receipt.${kind}`) : (outcome.text != null ? receiptText(outcome.text) : t(`approval.receipt.${kind}`));
  return (
    <div data-stub="DecisionReceipt" className={styles.root} data-kind={kind} role="status">
      <div className={styles.line}>
        <span className={styles.mark} aria-hidden="true" />
        <span>
          {label}
          {kind !== 'expired' && (
            <>
              {' │ '}
              <span className="num">{formatClock(outcome.at)}</span>
            </>
          )}
        </span>
      </div>
      {kind === 'expired' && (
        <p className={styles.note}>
          {t('approval.receipt.consequence', { note: note ?? expiredNote(origin, agent ?? t('approval.session')) })}
          {hook && <> <span className={styles.unverified}>{t('shared.unverified')}</span></>}
        </p>
      )}
      {kind === 'elsewhere' && <p className={styles.note}>{t('approval.receipt.elsewhereNote')}</p>}
      {kind === 'failed' && outcome.text && <p className={styles.note}>{outcome.text}</p>}
      {hook && (kind === 'expired' || kind === 'failed') && (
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
