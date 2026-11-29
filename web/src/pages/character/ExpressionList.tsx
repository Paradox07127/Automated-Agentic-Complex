// 角色页 动作 →「表情」: her package's facial animations by name; a click plays one on the live preview, a second click stops it.
import { useEffect, useState } from 'react';
import { getBridge, type CharacterExpression } from '../../bridge';
import type { Toast } from '../../features/character/feedback';
import { Empty, ErrBar, SearchField, Skel } from '../../ui';
import { DarkRow } from '../../ui/game';
import { failed } from './operatorScene';
import styles from './ExpressionList.module.css';

export interface ExpressionListProps {
  /** The character the page shows; another one reads her list anew. */
  character: string;
  /** The expression on the preview, null for none. */
  playing: string | null;
  onPlaying: (id: string | null) => void;
  toast: Toast;
}

/** Rows drawn at most: a package has well over a thousand. */
export const SHOWN = 200;

type Read = { character: string; rows: CharacterExpression[] } | { character: string; error: string };

export function ExpressionList(p: ExpressionListProps) {
  const [read, setRead] = useState<Read | null>(null);
  const [retries, setRetries] = useState(0);
  const [q, setQ] = useState('');
  useEffect(() => {
    let live = true;
    getBridge()
      .character.expressions()
      .then(
        (rows) => live && setRead({ character: p.character, rows }),
        (e: unknown) => live && setRead({ character: p.character, error: e instanceof Error ? e.message : String(e) }),
      );
    return () => {
      live = false;
    };
  }, [p.character, retries]);
  const mine = read?.character === p.character ? read : null;

  const pick = (id: string) => {
    const next = p.playing === id ? null : id;
    p.onPlaying(next);
    getBridge().avatar.preview.facial(next).catch(failed(next ? '播放表情' : '停止表情', p.toast));
  };

  const word = q.trim().toLowerCase();
  const rows = mine && 'rows' in mine ? mine.rows.filter((r) => r.name.toLowerCase().includes(word)) : [];
  const more = rows.length - SHOWN;

  return (
    <div className={styles.pane} data-expressions="">
      <SearchField value={q} label="搜索表情" placeholder="搜索表情名" onChange={setQ} />
      {mine === null ? (
        <Skel rows={8} />
      ) : 'error' in mine ? (
        <ErrBar message={`读取表情失败：${mine.error}`} onRetry={() => setRetries((n) => n + 1)} />
      ) : mine.rows.length === 0 ? (
        <Empty size="compact" title="这个角色的包里没有表情" />
      ) : rows.length === 0 ? (
        <Empty size="compact" title={`没有名字含「${q.trim()}」的表情`} />
      ) : (
        <div className={styles.list} role="list" aria-label="表情">
          {rows.slice(0, SHOWN).map((r) => (
            <div key={r.id} role="listitem" data-expression={r.id}>
              <DarkRow compact title={r.name} selected={p.playing === r.id} onPress={() => pick(r.id)} />
            </div>
          ))}
          {more > 0 && (
            <div role="listitem">
              <DarkRow compact mark="hollow" title={`还有 ${more} 条，输入关键词缩小范围`} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
