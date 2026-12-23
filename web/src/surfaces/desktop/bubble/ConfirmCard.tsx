import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { appNow } from '../../../bridge/clock';
import type { CardAction } from '../../../domain';
import { approvalView, dangerRuleText, useApprove, type ApprovalStackItem } from '../../../features/approval';
import { agentName } from '../../../features/approval/approvalView';
import { isUrgent, sessionName } from '../../../domain';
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

interface ConfirmCardProps {
  card: ApprovalStackItem;
  /** The other approvals waiting behind this one. */
  more: number;
  tail: TailSide;
  act: (a: CardAction) => void;
  /** Why the last decision did not go out; the buttons stay. */
  note: string | null;
}

/** 要你批准: a dangerous 批准 takes a second click and only the mouse; ✕ folds it into the status mark's 待批准 n. */
export function ConfirmCard({ card, more, tail, act, note }: ConfirmCardProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const v = approvalView(card);
  const allow = v.action('allow');
  const deny = v.action('deny');
  // agentd's stack keeps `seconds_left` as of the read that listed the card, which may be long before it shows here.
  const deadline = card.kind === 'approval' ? card.item.fetched_at + card.item.seconds_left * 1000 : card.item.expires_at;
  const leftNow = useMemo(() => (deadline == null ? null : Math.max(0, (deadline - appNow()) / 1000)), [deadline]);
  const secondsLeft = useCountdown(leftNow);
  const approve = useApprove(v.dangerous, () => allow && act(allow));
  const shown = v.cmd ?? v.previewText;
  // A coding tool's call names its agent and its session's folder; `source` is a display line whose form differs by producer
  // and in agentd's stack ends in the session's id.
  const [who, where] = card.kind === 'approval' && card.item.cwd ? [agentName(card.item.agent), sessionName(card.item.cwd)] : [];
  return (
    <div
      className={styles.confirm}
      data-region=""
      data-confirm=""
      data-danger={v.dangerous || undefined}
      role="alertdialog"
      aria-label={t('confirm.label', { title: v.title })}
    >
      {/* Before the window, so the keys at its ends cover the tail. */}
      <Tail to={tail} />
      <PopWin
        title={more > 0 ? `${unmasked(v.title)} │ ${t('confirm.more', { count: more })}` : unmasked(v.title)}
        aside={secondsLeft != null && <span role="timer" data-urgent={isUrgent(secondsLeft) || undefined}>{t('confirm.secondsLeft', { s: Math.ceil(secondsLeft) })}</span>}
        close={
          <span data-region="">
            <CloseKey box={{ width: 22, height: 22 }} label={t('confirm.fold')} onClick={() => act({ type: 'collapse', id: card.id })} />
          </span>
        }
        actions={
          <>
            {deny && (
              // Two 150 keys and 确认批准's countdown are wider than the window.
              <Btn variant="secondary" size="md" minWidth={approve.tail ? undefined : 150} tail="close" onClick={() => act(deny)}>
                {t('common:actions.deny')}
              </Btn>
            )}
            {allow && (
              <Btn variant="primary" size="md" minWidth={150} mouseOnly={v.dangerous} onClick={approve.press}>
                {approve.name}
                {approve.tail}
              </Btn>
            )}
          </>
        }
      >
        {who && where ? (v.cmd ? t('confirm.runIn', { who, where }) : `${who} │ ${where}`) : v.source}
        {shown && <q className={styles.cmd}>{shown}</q>}
        {v.dangerous && <span className={styles.risk} data-risk="">{dangerRuleText(v.danger_rule ?? '')}</span>}
        {note && <span className={styles.note} role="alert">{note}</span>}
      </PopWin>
    </div>
  );
}
