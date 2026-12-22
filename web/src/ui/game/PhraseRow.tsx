import { MoreKey } from './MoreKey';
import styles from './PhraseRow.module.css';

/** 口头禅胶囊（角色 › 设定 .cr-pp）：34 高白胶囊，台词、竖线后的触发时机、行尾「···」；add 款是描边的「＋ 添加」整行键。 */
export interface PhraseRowProps {
  /** 台词；add 款是键上的字 */
  text: string;
  /** 触发时机 */
  when?: string;
  /** 行尾「···」 */
  onMore?: () => void;
  /** 「＋ 添加口头禅」那一行 */
  add?: boolean;
  /** add 款按下 */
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
