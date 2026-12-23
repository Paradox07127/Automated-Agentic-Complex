import { Icon } from '../Icon';
import styles from './VersionMail.module.css';

/** From this many changes on the slot's edge is gold, as the game's rare items have it. */
const BIG = 15;

/** 信箱里的一封版本更新（游戏邮箱 mailcell） */
export interface VersionMailProps {
  title: string;
  sub: string;
  tag?: string | undefined;
  count: number;
  countLabel: string;
  isNew: boolean;
  newLabel: string;
  selected: boolean;
  onPress: () => void;
}

export function VersionMail({ title, sub, tag, count, countLabel, isNew, newLabel, selected, onPress }: VersionMailProps) {
  return (
    <span className={styles.row} data-stub="VersionMail" data-on={selected || undefined} data-read={!isNew || undefined}>
      <button type="button" aria-pressed={selected} aria-description={isNew ? newLabel : undefined} title={title} onClick={onPress}>
        <span className={styles.stamp} aria-hidden="true">
          <Icon name="mail" size={24} />
        </span>
        <span className={styles.tx}>
          <b>{title}</b>
          <small>
            {tag && <em>{tag}</em>}
            {sub}
          </small>
        </span>
        <span className={styles.slot} data-big={count >= BIG || undefined}>
          <span className={styles.cube} aria-hidden="true">
            <Icon name="data" size={24} />
          </span>
          <em>{countLabel}</em>
        </span>
      </button>
      {isNew && (
        <i className={styles.nw} data-new="" aria-hidden="true">
          NEW
        </i>
      )}
    </span>
  );
}
