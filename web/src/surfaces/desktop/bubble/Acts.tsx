import { useTranslation } from 'react-i18next';
import { Btn, Icon, type IconName } from '../../../ui';
import { CloseKey } from '../../../ui/game';
import styles from './Bubble.module.css';

/** The votes 有用 and 少说点 post as POST /feedback `value`. */
export type Vote = 'useful' | 'less';

export const VOTES: { value: Vote; icon: IconName }[] = [
  { value: 'useful', icon: 'thumbup' },
  { value: 'less', icon: 'thumbdown' },
];

export interface ActsProps {
  replyLabel?: string;
  onReply: () => void;
  /** 有用 and 少说点, for a thought or a line she said on her own: the vote already sent for it; null hides them. */
  vote: { sent: Vote | null; send: (value: Vote) => void } | null;
  /** 停止, while her foreground turn thinks or streams or her voice plays; null hides it. */
  onStop?: (() => void) | null;
}

/** 停止, beside 回复 or alone while she thinks. */
export function StopAct({ onStop }: { onStop: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <Btn variant="ghost" size="sm" onClick={onStop}>
      {t('common:actions.stop')}
    </Btn>
  );
}

/** 关闭, only the line or thought shown now. */
export function CloseAct({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <span className={styles.x} data-region="">
      <CloseKey box={{ width: 22, height: 22 }} label={t('common:actions.close')} onClick={onClose} />
    </span>
  );
}

export function Acts({ replyLabel, onReply, vote, onStop = null }: ActsProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <div className={styles.acts} data-bubble-acts="">
      <Btn variant="ghost" size="sm" onClick={onReply}>
        {replyLabel ?? t('bubble.reply')}
      </Btn>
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
