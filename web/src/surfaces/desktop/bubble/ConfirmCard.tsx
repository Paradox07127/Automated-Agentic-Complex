import { useTranslation } from 'react-i18next';
import type { CardAction } from '../../../domain';
import { approvalView, dangerRuleText, TimeLeft, useApprove, type ApprovalStackItem } from '../../../features/approval';
import { Btn } from '../../../ui/Btn';
import { CloseKey } from '../../../ui/game';
import { useCountdown } from '../../../ui/useCountdown';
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
 * 要你批准 in the game's yellow-headed window (commonpopupbg), small: 待批准 and the time left on the yellow band, then the
 * title, where it came from, the command and 详情; a dangerous call has the red alarm strip over the band with the rule it
 * hit. 拒绝 and 批准 ride the window's bottom edge, as on every approval surface. It does not go by itself; the close key on
 * the top right corner folds it into the status mark's 待批准 n.
 */
export function ConfirmCard({ card, more, tail = null, act, onDetails, note = null }: ConfirmCardProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const v = approvalView(card);
  const allow = v.action('allow');
  const deny = v.action('deny');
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
      <div className={styles.win} data-depth="">
        <span className={styles.close} data-region="">
          <CloseKey box={{ width: 22, height: 22 }} label={t('confirm.fold')} onClick={() => act({ type: 'collapse', id: card.id })} />
        </span>
        {v.dangerous && <p className={styles.alarm}>{dangerRuleText(v.dangerRule ?? '')}</p>}
        <p className={styles.head} data-drag="">
          {t('common:status.awaitingApproval')}{more > 0 && ` │ ${t('confirm.more', { count: more })}`}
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
        <span className={styles.link}>
          <Btn variant="text" size="sm" onClick={onDetails}>
            {t('common:actions.details')}
          </Btn>
        </span>
      </div>
      <div className={styles.row}>
        {deny && (
          <Btn variant="secondary" size="sm" onClick={() => act(deny)}>
            {t('common:actions.deny')}
          </Btn>
        )}
        {allow && (
          <Btn variant={v.dangerous ? 'danger' : 'primary'} size="sm" mouseOnly={v.dangerous} onClick={approve.press}>
            {approve.name}
            {approve.tail}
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
