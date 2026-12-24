import { useMemo } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { appNow } from '../../../bridge/clock';
import type { CardAction } from '../../../domain';
import { approvalView, dangerRuleText, useApprove, type ApprovalStackItem } from '../../../features/approval';
import { isUrgent } from '../../../domain';
import { navRoute } from '../../../shell/nav';
import { Btn } from '../../../ui/Btn';
import { CloseKey, PopWin } from '../../../ui/game';
import { useCountdown } from '../../../ui/useCountdown';
import styles from './ConfirmCard.module.css';
import { unmasked } from '../../../i18n/unmask';

/** The edge toward her the card's tail leaves from. */
export type TailSide = 'left' | 'right' | 'bottom' | null;

export const Tail = ({ to }: { to: TailSide }) => to && (
  <svg className={styles.tail} data-tail={to} viewBox="0 0 12 10" aria-hidden="true">
    <path d="M0 0h12L2 10z" />
  </svg>
);

/** ✕ that folds the card into the status mark. */
export function FoldKey({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation('surfaces');
  return (
    <span data-region="">
      <CloseKey box={{ width: 22, height: 22 }} label={t('confirm.fold')} onClick={onClick} />
    </span>
  );
}

interface ConfirmCardProps {
  card: ApprovalStackItem;
  /** The other approvals waiting behind this one. */
  more: number;
  tail: TailSide;
  act: (a: CardAction) => void;
  /** Why the last decision did not go out; the buttons stay. */
  note: string | null;
}

/** 要你批准: a dangerous 批准 takes a second press; ✕ folds it into the status mark's 待批准 n. Work for a coding engine opens its full
 *  card instead, which asks what it may do. */
export function ConfirmCard({ card, more, tail, act, note }: ConfirmCardProps) {
  const { t } = useTranslation(['surfaces', 'common', 'features', 'plugins']);
  const v = approvalView(card);
  const allow = v.action('allow');
  const deny = v.action('deny');
  const dispatch = card.kind === 'approval' && card.item.approval_kind === 'dispatch';
  // agentd's stack keeps `seconds_left` as of the read that listed the card, which may be long before it shows here.
  const deadline = card.kind === 'approval' ? card.item.fetched_at + card.item.seconds_left * 1000 : card.item.expires_at;
  const leftNow = useMemo(() => (deadline == null ? null : Math.max(0, (deadline - appNow()) / 1000)), [deadline]);
  const secondsLeft = useCountdown(leftNow);
  const approve = useApprove(v.dangerous, () => allow && act(allow));
  const shown = v.cmd ?? v.previewText;
  return (
    <div
      className={styles.confirm}
      data-region=""
      data-confirm=""
      data-danger={v.dangerous || undefined}
      role="alertdialog"
      aria-label={t('confirm.label', { title: v.title })}
      onKeyDown={approve.onKeyDown}
    >
      <PopWin
        title={more > 0 ? `${unmasked(v.title)} │ ${t('confirm.more', { count: more })}` : unmasked(v.title)}
        aside={secondsLeft != null && <span role="timer" data-urgent={isUrgent(secondsLeft) || undefined}>{t('confirm.secondsLeft', { s: Math.ceil(secondsLeft) })}</span>}
        tail={<Tail to={tail} />}
        close={<FoldKey onClick={() => act({ type: 'collapse', id: card.id })} />}
        actions={
          <>
            {deny && (
              // Two 150 keys and 确认批准's countdown are wider than the window.
              <Btn variant="secondary" size="md" minWidth={approve.tail ? undefined : 150} tail="close" onClick={() => act(deny)}>
                {t('common:actions.deny')}
              </Btn>
            )}
            {dispatch ? (
              <Btn variant="primary" size="md" minWidth={150} onClick={() => getBridge().window.openMain(navRoute({ page: 'tasks', sel: card.id }))}>
                {t('common:actions.details')}
              </Btn>
            ) : allow && (
              <Btn variant="primary" size="md" minWidth={150} onClick={approve.press}>
                {approve.name}
                {approve.tail}
              </Btn>
            )}
          </>
        }
      >
        {v.source}
        {shown && <q className={styles.cmd}>{shown}</q>}
        {card.kind === 'approval' && card.item.summary_truncated && (
          <span className={styles.note}>
            <Trans t={t} i18nKey="features:approval.cmdTruncated" values={{ length: card.item.orig_len ?? '—' }} components={{ num: <span className="num" /> }} />
          </span>
        )}
        {v.dangerous && <span className={styles.risk} data-risk="">{dangerRuleText(v.danger_rule ?? '')}</span>}
        {note && <span className={styles.note} role="alert">{note}</span>}
      </PopWin>
    </div>
  );
}
