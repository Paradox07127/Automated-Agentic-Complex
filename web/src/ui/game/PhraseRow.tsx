import { MoreKey } from './MoreKey';
import styles from './PhraseRow.module.css';

/** 口头禅胶囊（角色 › 设定 .cr-pp） */
export interface PhraseRowProps {
  text: string;
  when?: string;
  onMore?: () => void;
  add?: boolean;
  onAdd?: () => void;
}

export function PhraseRow({ text, when, onMore, add, onAdd }: PhraseRowProps) {
  if (add)
    return (
      <div className={styles.pp} data-stub="PhraseRow" data-add="" data-depth="">
        <button type="button" onClick={onAdd}>
          ＋ {text}
        </button>
      </div>
    );
  return (
    <div className={styles.pp} data-stub="PhraseRow" data-depth="">
      <b title={text}>{text}</b>
      {when != null && <small>{when}</small>}
      {onMore && (
        <span className={styles.more}>
          <MoreKey size="lg" onClick={onMore} />
        </span>
      )}
    </div>
  );
}
