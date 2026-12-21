import { Icon } from '../Icon';
import styles from './VersionMail.module.css';

/** From this many changes on the slot's edge is gold, as the game's rare items have it. */
const BIG = 15;

/** 信箱里的一封版本更新（游戏邮箱 mailcell）：70 高，左端终末地印戳，标题最多两行，副行是日期和渠道，右端格子写改了几项；未读的有圆点和右上角 NEW，选中是浅色板。窄于 900 px 时印戳和格子不画。撑满所在的列。 */
export interface VersionMailProps {
  title: string;
  /** 副行：日期 · 渠道 */
  sub: string;
  /** 副行前的黄色小标，如「当前版本」 */
  tag?: string | undefined;
  /** 改动数，15 起金边 */
  count: number;
  /** 格子上的字，如「24 项」 */
  countLabel: string;
  isNew: boolean;
  /** 未读的一封读屏时多念的那个词 */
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
