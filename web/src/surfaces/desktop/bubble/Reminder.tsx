import type { ReminderCard } from './useBubbleCards';
import styles from './Bubble.module.css';
import { unmasked } from '../../../i18n/unmask';

/** 提醒到点: what she was asked to remind; it stays until the strip's 关闭, which marks it read and done, so it needs no button. */
export function Reminder({ card }: { card: ReminderCard }) {
  return (
    <div className={styles.main} data-kind="reminder">
      <p key={card.id} className={`${styles.text} ${styles.fade}`}>
        {unmasked(card.title)}
      </p>
    </div>
  );
}
