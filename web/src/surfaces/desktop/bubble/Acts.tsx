import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../../ui';
import styles from './Bubble.module.css';

/** The votes 有用 and 少说点 post as POST /feedback `value`. */
export type Vote = 'useful' | 'less';

const VOTES: { value: Vote; icon: IconName }[] = [
  { value: 'useful', icon: 'thumbup' },
  { value: 'less', icon: 'thumbdown' },
];

export interface ActsProps {
  replyLabel?: string;
  onReply: () => void;
  /** 有用 and 少说点, for a thought or a line she said on her own: the vote already sent for it; null hides them. */
  vote: { sent: Vote | null; send: (value: Vote) => void } | null;
  /** 停止, while her foreground turn thinks or streams; null hides it. */
  onStop?: (() => void) | null;
}

/** 停止 in the bubble's own capsule, beside 回复 or alone while she thinks. */
export function StopAct({ onStop }: { onStop: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <button type="button" className={styles.act} data-region="" onClick={onStop}>
      {t('common:actions.stop')}
    </button>
  );
}

/** 关闭, only the line or thought shown now. */
export function CloseAct({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <button type="button" className={styles.x} data-region="" title={t('common:actions.close')} aria-label={t('common:actions.close')} onClick={onClose}>
      <Icon name="close" size={12} />
    </button>
  );
}

export function Acts({ replyLabel, onReply, vote, onStop = null }: ActsProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <div className={styles.acts} data-bubble-acts="">
      <button type="button" className={styles.act} data-region="" onClick={onReply}>
        {replyLabel ?? t('bubble.reply')}
      </button>
      {onStop && <StopAct onStop={onStop} />}
      {vote &&
        VOTES.map(({ value, icon }) => {
          const label = t(`bubble.vote.${value}`);
          return (
            <button
              key={value}
              type="button"
              className={`${styles.act} ${styles.vote}`}
              data-region=""
              title={label}
              disabled={vote.sent != null}
              aria-pressed={vote.sent === value}
              aria-label={vote.sent === value ? t('bubble.vote.sent', { label }) : label}
              onClick={() => vote.send(value)}
            >
              <Icon name={icon} size={14} />
            </button>
          );
        })}
    </div>
  );
}
