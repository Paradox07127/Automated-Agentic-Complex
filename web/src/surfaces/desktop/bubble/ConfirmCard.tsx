import { useTranslation } from 'react-i18next';
import { approvalView, TimeLeft, useApprove, type ApprovalStackItem } from '../../../features/approval';
import { useCountdown } from '../../../features/approval/useCountdown';
import { Btn } from '../../../ui/Btn';
import { CloseKey } from '../../../ui/game';
import { Paper } from '../../../ui/Paper';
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
 * 要你批准 on the decision paper: the striped top edge, the tag with the time left, the title, where it came from, the
 * command, then 详情 │ 拒绝 │ (本对话都允许) │ 批准 as on every approval surface. It does not go by itself; the close key at
 * the top right folds it into the status mark's 待批准 n.
 */
export function ConfirmCard({ card, more, tail = null, act, onDetails, note = null }: ConfirmCardProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const v = approvalView(card);
  const allow = v.action('allow');
  const deny = v.action('deny');
  const session = v.allowSession ? v.action('allow_session') : null;
  const secondsLeft = useCountdown(v.secondsLeft);
  const approve = useApprove(v.dangerous, () => allow && act(v.dangerous ? ({ ...allow, confirmed: true } as CardAction) : allow));
  const shown = v.cmd ?? v.previewText;
  return (
    <div
      className={styles.card}
      data-theme="light"
      data-region=""
      data-confirm=""
      data-danger={v.dangerous || undefined}
      data-tail={tail ?? undefined}
      role="alertdialog"
      aria-label={t('confirm.label', { title: v.title })}
    >
      <Paper priority={v.dangerous ? 0 : 1}>
      <span className={styles.drag} data-drag="" aria-hidden="true" />
      <span className={styles.close}>
        <CloseKey box={{ width: 22, height: 22 }} label={t('confirm.fold')} onClick={() => act({ type: 'collapse', id: card.id })} />
      </span>
      <p className={styles.tag}>
        <span aria-hidden="true">◆</span> {t('common:status.awaitingApproval')}{more > 0 && ` │ ${t('confirm.more', { count: more })}`}
        {secondsLeft != null && (
          <span className={styles.time}>
            <TimeLeft secondsLeft={secondsLeft} />
          </span>
        )}
      </p>
      <div className={styles.scroll}>
        <h4 className={styles.title}>{v.title}</h4>
        {v.origin && <p className={styles.who}>{v.origin}</p>}
        {shown && <q className={styles.cmd}>{shown}</q>}
      </div>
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
          <Btn variant={v.dangerous ? 'danger' : 'primary'} size="sm" mouseOnly={v.dangerous} onClick={approve.press}>
            {approve.name}
            {approve.tail}
          </Btn>
        )}
      </div>
      </Paper>
      {tail && (
        <svg className={styles.tail} viewBox="0 0 12 10" aria-hidden="true">
          <path d="M0 0h12L2 10z" />
        </svg>
      )}
    </div>
  );
}
