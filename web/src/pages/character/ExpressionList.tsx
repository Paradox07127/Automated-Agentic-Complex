// 角色页 动作 →「表情」: the emotion poses her face can show, by their Chinese names, four to a line; a click holds one on the live
// preview, a second click or the foot bar's 停止表情 lets it go.
import { useState } from 'react';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { getBridge, type CharacterExpression } from '../../bridge';
import type { Toast } from '../../shell/feedback';
import i18next from '../../i18n';
import { Btn, Empty, ErrBar, SearchField, Skel } from '../../ui';
import { DarkRow, FootBar } from '../../ui/game';
import { failed } from './operatorScene';
import styles from './ExpressionList.module.css';

interface ExpressionListProps {
  /** The character the page shows; another one reads her list anew. */
  character: string;
  /** The expression on the preview, null for none. */
  playing: string | null;
  onPlaying: (id: string | null) => void;
  toast: Toast;
}

/** The game's emotion names (the key of `data_facialmorph_emotion_<key>` without its size and take letters) in Chinese. */
const EMOTIONS = [
  'normal', 'happy', 'happysquint', 'serious', 'thinkcloseeyes', 'thinklookleft', 'sad', 'angry', 'surprised', 'worried', 'puzzle', 'confidence',
  'shy', 'afraid', 'tsundere', 'favour', 'relax', 'sleepy', 'dead', 'despise', 'disdain', 'pain', 'vertigo', 'fightidle',
] as const;
type Emotion = (typeof EMOTIONS)[number];
const isEmotion = (k: string): k is Emotion => (EMOTIONS as readonly string[]).includes(k);
const emotion = (k: Emotion) => i18next.t(`character:expressions.emotion.${k}`);

/** `happym` 开心·中, `surprisedlb` 惊讶·强 B, `seriousa` 严肃; a key outside the table stays as it is. */
function expressionLabel(key: string): string {
  const sized = /^(.+?)([sml])([ab])?$/.exec(key);
  if (sized && isEmotion(sized[1]!))
    return i18next.t('character:expressions.sized', { emotion: emotion(sized[1]), size: i18next.t(`character:expressions.size.${sized[2] as 's' | 'm' | 'l'}`), take: sized[3] === 'b' ? ' B' : '' });
  const take = /^(.*?)([ab])?$/.exec(key)!;
  return isEmotion(take[1]!) ? `${emotion(take[1])}${take[2] === 'b' ? ' B' : ''}` : key;
}

export function ExpressionList(p: ExpressionListProps) {
  const { t } = useTranslation(['character', 'common']);
  // Read once per character; a package install or removal invalidates 'character' and reads it again.
  const read = useQuery({ queryKey: ['character', 'expressions', p.character], queryFn: () => getBridge().character.expressions(), staleTime: Infinity });
  const [q, setQ] = useState('');
  const mine: { rows: CharacterExpression[] } | { error: string } | null = read.data ? { rows: read.data } : read.isError ? { error: errorText(read.error) } : null;

  const pick = (id: string) => {
    const next = p.playing === id ? null : id;
    const was = p.playing;
    p.onPlaying(next);
    getBridge().avatar.preview.facial(next).catch((e: unknown) => {
      // The row lights only while the face holds it.
      p.onPlaying(was);
      failed(t(next ? 'expressions.play' : 'expressions.stop'), p.toast)(e);
    });
  };

  const word = q.trim().toLowerCase();
  const rows = mine && 'rows' in mine
    ? mine.rows.map((r) => ({ ...r, label: expressionLabel(r.name) || r.id })).filter((r) => r.label.toLowerCase().includes(word) || r.name.toLowerCase().includes(word))
    : [];

  const held = mine && 'rows' in mine ? mine.rows.find((r) => r.id === p.playing) : undefined;
  return (
    <div className={styles.pane} data-expressions="">
      <SearchField look="capsule" value={q} label={t('expressions.search')} placeholder={t('expressions.searchPlaceholder')} onChange={setQ} />
      {mine === null ? (
        <Skel rows={8} />
      ) : 'error' in mine ? (
        <ErrBar message={t('expressions.readFailed', { error: mine.error })} onRetry={() => void read.refetch()} />
      ) : mine.rows.length === 0 ? (
        <Empty size="compact" title={t('expressions.none')} />
      ) : rows.length === 0 ? (
        <Empty size="compact" title={t('expressions.noMatch', { q: q.trim() })} />
      ) : (
        <div className={styles.list} role="list" aria-label={t('common:nav.expressions')}>
          {rows.map((r) => (
            <div key={r.id} role="listitem" data-expression={r.id}>
              <DarkRow compact noLead title={r.label} selected={p.playing === r.id} onPress={() => pick(r.id)} />
            </div>
          ))}
        </div>
      )}
      {p.playing != null && (
        <FootBar
          label={t('expressions.holding')}
          hint={
            <>
              <b className={styles.held}>{held ? expressionLabel(held.name) || held.id : p.playing}</b>
              {t('expressions.onPreview')}
            </>
          }
          actions={
            <Btn size="sm" onClick={() => pick(p.playing!)}>
              {t('expressions.stopKey')}
            </Btn>
          }
        />
      )}
    </div>
  );
}
