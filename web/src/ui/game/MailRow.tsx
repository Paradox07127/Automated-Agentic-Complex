import type { ReactNode } from 'react';
import { StateGlyph } from './StateGlyph';
import styles from './MailRow.module.css';

/** 收件箱行（游戏邮箱 mailcell） */
export interface MailRowProps {
  kind: string;
  title: string;
  sub: ReactNode;
  isNew?: boolean;
  newLabel?: string;
  selected: boolean;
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
