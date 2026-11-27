import { Icon, type IconName } from '../../../ui';
import styles from './Bubble.module.css';

/** The votes 有用 and 少说点 post as POST /feedback `value`. */
export type Vote = 'useful' | 'less';

const VOTES: { value: Vote; label: string; icon: IconName }[] = [
  { value: 'useful', label: '有帮助', icon: 'thumbup' },
  { value: 'less', label: '减少此类提示', icon: 'thumbdown' },
];

export interface ActsProps {
  replyLabel?: string;
  onReply: () => void;
  /** 关闭, only the line or thought shown now; null hides it. */
  onClose: (() => void) | null;
  /** 有用 and 少说点, for a thought or a line she said on her own: the vote already sent for it; null hides them. */
  vote: { sent: Vote | null; send: (value: Vote) => void } | null;
  /** 停止, while her foreground turn thinks or streams; null hides it. */
  onStop?: (() => void) | null;
}

/** 停止 in the bubble's own capsule, beside 回复 or alone while she thinks. */
export function StopAct({ onStop }: { onStop: () => void }) {
  return (
    <button type="button" className={styles.act} data-region="" onClick={onStop}>
      停止
    </button>
  );
}

export function Acts({ replyLabel = '回复', onReply, onClose, vote, onStop = null }: ActsProps) {
  return (
    <div className={styles.acts} data-bubble-acts="">
      <button type="button" className={styles.act} data-region="" onClick={onReply}>
        {replyLabel}
      </button>
      {onStop && <StopAct onStop={onStop} />}
      {vote &&
        VOTES.map(({ value, label, icon }) => (
          <button
            key={value}
            type="button"
            className={`${styles.act} ${styles.vote}`}
            data-region=""
            title={label}
            disabled={vote.sent != null}
            aria-pressed={vote.sent === value}
            aria-label={vote.sent === value ? `${label}（已发送）` : label}
            onClick={() => vote.send(value)}
          >
            <Icon name={icon} size={14} />
          </button>
        ))}
      {onClose && (
        <button type="button" className={styles.x} data-region="" title="关闭" aria-label="关闭" onClick={onClose}>
          <Icon name="close" size={12} />
        </button>
      )}
    </div>
  );
}
