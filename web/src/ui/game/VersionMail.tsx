import { Icon } from '../Icon';
import { NewTag } from './Marks';
import styles from './VersionMail.module.css';

/** From this many changes on the slot's edge is gold, as the game's rare items have it. */
const BIG = 15;

/** 信箱里的一行：版本更新或一条消息（游戏邮箱 mailcell） */
export interface VersionMailProps {
  title: string;
  sub: string;
  tag?: string | undefined;
  /** 右端格子里的改动条数 */
  changes?: { count: number; label: string };
  isNew: boolean;
  newLabel: string;
  selected: boolean;
  onPress: () => void;
}

export function VersionMail({ title, sub, tag, changes, isNew, newLabel, selected, onPress }: VersionMailProps) {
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
        {changes && (
          <span className={styles.slot} data-big={changes.count >= BIG || undefined}>
            <span className={styles.cube} aria-hidden="true">
              <Icon name="data" size={24} />
            </span>
            <em>{changes.label}</em>
          </span>
        )}
      </button>
      {isNew && <NewTag />}
    </span>
  );
}
