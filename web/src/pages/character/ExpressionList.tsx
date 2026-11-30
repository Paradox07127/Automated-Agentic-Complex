// 角色页 动作 →「表情」: the emotion poses her face can show, by their Chinese names; a click holds one on the live preview, a second click lets it go.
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

/** The game's emotion names (the key of `data_facialmorph_emotion_<key>` without its size and take letters) in Chinese. */
const EMOTIONS: Readonly<Record<string, string>> = {
  normal: '平静', happy: '开心', happysquint: '眯眼笑', serious: '严肃', thinkcloseeyes: '闭眼思考', thinklookleft: '侧目思考',
  sad: '难过', angry: '生气', surprised: '惊讶', worried: '担心', puzzle: '疑惑', confidence: '自信', shy: '害羞', afraid: '害怕',
  tsundere: '傲娇', favour: '喜爱', relax: '放松', sleepy: '困倦', dead: '呆住', despise: '鄙视', disdain: '不屑', pain: '痛苦',
  vertigo: '眩晕', fightidle: '戒备',
};
const SIZES: Readonly<Record<string, string>> = { s: '轻', m: '中', l: '强' };

/** `happym` 开心·中, `surprisedlb` 惊讶·强 B, `seriousa` 严肃; a key outside the table stays as it is. */
export function expressionLabel(key: string): string {
  const sized = /^(.+?)([sml])([ab])?$/.exec(key);
  if (sized && Object.hasOwn(EMOTIONS, sized[1]!)) return `${EMOTIONS[sized[1]!]}·${SIZES[sized[2]!]}${sized[3] === 'b' ? ' B' : ''}`;
  const take = /^(.*?)([ab])?$/.exec(key)!;
  return Object.hasOwn(EMOTIONS, take[1]!) ? `${EMOTIONS[take[1]!]}${take[2] === 'b' ? ' B' : ''}` : key;
}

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
  const rows = mine && 'rows' in mine
    ? mine.rows.map((r) => ({ ...r, label: expressionLabel(r.name) || r.id })).filter((r) => r.label.toLowerCase().includes(word) || r.name.toLowerCase().includes(word))
    : [];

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
          {rows.map((r) => (
            <div key={r.id} role="listitem" data-expression={r.id}>
              <DarkRow compact title={r.label} selected={p.playing === r.id} onPress={() => pick(r.id)} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
