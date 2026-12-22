import type { ReactNode } from 'react';
import { StateGlyph } from './StateGlyph';
import styles from './MailRow.module.css';

/** 收件箱行（游戏邮箱 mailcell）：60 高，左端 46 宽的竖排类别字块，标题一行、副行一行；未选是半透明深灰，选中是浅色板配黄色字块；新的一条右上角一枚 NEW。撑满所在的列。 */
export interface MailRowProps {
  /** 竖排类别字（两个字） */
  kind: string;
  title: string;
  sub: ReactNode;
  /** 右上角的 NEW */
  isNew?: boolean;
  /** 新的一条读屏时多念的那个词 */
  newLabel?: string;
  selected: boolean;
  /** 已处理、等着滑出：不再可点，右端转圈 */
  busy?: boolean;
  onPress: () => void;
}

export function MailRow({ kind, title, sub, isNew, newLabel, selected, busy, onPress }: MailRowProps) {
  return (
    <span className={styles.row} data-stub="MailRow" data-on={selected || undefined} data-busy={busy || undefined}>
      <button type="button" aria-pressed={selected} aria-description={isNew ? newLabel : undefined} disabled={busy} title={title} onClick={onPress}>
        <span className={styles.tp}>{kind}</span>
        <span className={styles.tx}>
          <b>{title}</b>
          <small>{sub}</small>
        </span>
        {busy && (
          <span className={styles.spin}>
            <StateGlyph shape="ring" size={14} />
          </span>
        )}
      </button>
      {isNew && (
        <i className={styles.nw} data-new="" aria-hidden="true">
          NEW
        </i>
      )}
    </span>
  );
}
