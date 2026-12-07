import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { approvalView, CONFIRM_MS, type ApprovalStackItem } from '../../../features/approval';
import { ConfirmLeft } from '../../../features/approval/ApprovalCard';
import { useCountdown } from '../../../features/approval/useCountdown';
import { Btn } from '../../../ui/Btn';
import { Icon } from '../../../ui/Icon';
import type { CardAction } from '../../stack/actions';
import styles from './ConfirmCard.module.css';

export interface ConfirmCardProps {
  card: ApprovalStackItem;
  /** The other approvals waiting behind this one. */
  more: number;
  tail?: 'left' | 'right' | 'bottom' | null;
  act: (a: CardAction) => void;
  /** 详情: the task or session it came from. */
  onDetails: () => void;
  /** Why the last decision did not go out; the buttons stay. */
  note?: string | null;
}

/**
 * 要你批准 on the white paper card (the chat page's `.swap`): the striped top edge, the tag with the time left, the title,
 * where it came from, the command, the time-left line, 详情 and 拒绝 / 本对话都允许 / 批准. It does not go by itself; ✕ folds it into the
 * status mark's 待批准 n.
 */
export function ConfirmCard({ card, more, tail = null, act, onDetails, note = null }: ConfirmCardProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const v = approvalView(card);
  const allow = v.action('allow');
  const deny = v.action('deny');
  const session = v.allowSession ? v.action('allow_session') : null;
  const secondsLeft = useCountdown(v.secondsLeft);
  // A dangerous 批准 turns into 确认批准; only a second click within CONFIRM_MS decides.
  const [confirming, setConfirming] = useState(false);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(confirmTimer.current), []);
  const approve = (a: CardAction) => {
    if (!v.dangerous) return act(a);
    clearTimeout(confirmTimer.current);
    if (!confirming) {
      setConfirming(true);
      confirmTimer.current = setTimeout(() => setConfirming(false), CONFIRM_MS);
      return;
    }
    setConfirming(false);
    act({ ...a, confirmed: true } as CardAction);
  };
  const left = secondsLeft != null && v.windowS ? Math.max(0, Math.min(1, secondsLeft / v.windowS)) : null;
  const shown = v.cmd ?? v.previewText;
  return (
    <div
      className={styles.paper}
      data-theme="light"
      data-region=""
      data-confirm=""
      data-danger={v.dangerous || undefined}
      data-tail={tail ?? undefined}
      role="alertdialog"
      aria-label={t('confirm.label', { title: v.title })}
    >
      <span className={styles.drag} data-drag="" aria-hidden="true" />
      <p className={styles.tag}>
        <span aria-hidden="true">◆</span> {t('common:status.awaitingApproval')}{more > 0 && ` │ ${t('confirm.more', { count: more })}`}
        {secondsLeft != null && <span className={styles.time}>{t('confirm.timeLeft', { seconds: Math.ceil(secondsLeft) })}</span>}
        <button type="button" className={styles.fold} aria-label={t('confirm.fold')} title={t('confirm.fold')} onClick={() => act({ type: 'collapse', id: card.id })}>
          <Icon name="close" size={14} />
        </button>
      </p>
      <div className={styles.scroll}>
        <h4 className={styles.title}>{v.title}</h4>
        {v.origin && <p className={styles.who}>{v.origin}</p>}
        {shown && <q className={styles.cmd}>{shown}</q>}
      </div>
      {left != null && (
        <div className={styles.left} aria-hidden="true">
          <i style={{ transform: `scaleX(${left})` }} />
        </div>
      )}
      {note && <p className={styles.err} role="alert">{note}</p>}
      <div className={styles.row}>
        <span className={styles.link}>
          <Btn variant="text" size="sm" onClick={onDetails}>
            {t('common:actions.details')}
          </Btn>
        </span>
        {deny && (
          <Btn variant="secondary" size="sm" onClick={() => act(deny)}>
            {t('common:actions.deny')}
          </Btn>
        )}
        {session && (
          <Btn variant="secondary" size="sm" onClick={() => act(session)}>
            {t('common:actions.allowForThisChat')}
          </Btn>
        )}
        {allow && (
          <Btn variant="primary" size="sm" mouseOnly={v.dangerous} onClick={() => approve(allow)}>
            {v.dangerous && confirming ? t('confirm.confirmApprove') : t('common:actions.approve')}
            {v.dangerous && confirming && <ConfirmLeft />}
          </Btn>
        )}
      </div>
      {tail && (
        <svg className={styles.tail} viewBox="0 0 12 10" aria-hidden="true">
          <path d="M0 0h12L2 10z" />
        </svg>
      )}
    </div>
  );
}
