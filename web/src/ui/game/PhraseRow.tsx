import type { ReactNode } from 'react';
import styles from './PhraseRow.module.css';

/** 口头禅胶囊（角色 › 设定 .cr-pp） */
export interface PhraseRowProps {
  text: string;
  when?: string;
  /** ··· at the capsule's end */
  menu?: ReactNode;
  add?: boolean;
  onAdd?: () => void;
}

export function PhraseRow({ text, when, menu, add, onAdd }: PhraseRowProps) {
  if (add)
    return (
      <div className={styles.pp} data-stub="PhraseRow" data-add="">
        <button type="button" onClick={onAdd}>
          ＋ {text}
        </button>
      </div>
    );
  return (
    <div className={styles.pp} data-stub="PhraseRow">
      <b title={text}>{text}</b>
      {when != null && <small>{when}</small>}
      {menu && <span className={styles.more}>{menu}</span>}
    </div>
  );
}
