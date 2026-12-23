import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import { CharacterArt } from '../CharacterArt';
import { delayClip, useGameClip } from '../fx/useGameClip';
import { Pill } from '../Pill';
import { KitGlyph } from './KitGlyph';
import styles from './FitCell.module.css';

/** 衣柜格（游戏道具格 .cr-fit） */
export interface FitCellProps {
  label: string;
  /** 缩略图地址；不给或读不出来时画空缩略图 */
  thumb?: string | undefined;
  source: 'own' | 'imported';
  mark?: string;
  pressed?: boolean;
  pending?: boolean;
  i?: number;
  onClick?: () => void;
}

export function FitCell({ label, thumb, source, mark, pressed = false, pending, i, onClick }: FitCellProps) {
  const { t } = useTranslation('game');
  const ref = useRef<HTMLButtonElement>(null);
  const clip = useMemo(() => delayClip(gameClips.wikiCellIn, (i ?? 0) * 40), [i]);
  useGameClip(clip, ref, { autoplay: true });
  const [failed, setFailed] = useState<string>();
  const src = thumb !== failed ? thumb : undefined;
  return (
    <button ref={ref} type="button" className={styles.cell} data-g="cell" data-stub="FitCell" data-source={source} aria-pressed={pressed} onClick={onClick}>
      <span className={styles.th}>{src ? <img src={src} alt="" onError={() => setFailed(src)} /> : <CharacterArt kind="portrait" w={150} h={128} />}</span>
      <b className={styles.nm} title={label}>
        {label}
      </b>
      {mark != null && (
        <span className={styles.mark} aria-hidden="true">
          <Pill tone="info">{mark}</Pill>
        </span>
      )}
      {pressed && <i className={styles.tick} aria-hidden="true" />}
      {pending && <i className={styles.rd} role="img" aria-label={t('indexCell.pending')} />}
    </button>
  );
}

/** 衣柜最后一格（.cr-fit.add） */
export interface FitAddProps {
  label: string;
  /** 0–1：正在导入的进度；不给是空闲 */
  progress?: number | undefined;
  disabledReason?: string | undefined;
  onClick: () => void;
  children?: ReactNode;
}

const KATAKANA = /[\u30a0-\u30ff]/;

/** The words with a <wbr> between each two, for a label that may break only there (word-break: keep-all). */
function wordBreaks(text: string, lang: string): ReactNode[] {
  const out: ReactNode[] = [];
  for (const { segment, index } of new Intl.Segmenter(lang, { granularity: 'word' }).segment(text)) {
    // ICU cuts some katakana loanwords in two (インポート → イン ポート).
    if (index > 0 && !(KATAKANA.test(text[index - 1]!) && KATAKANA.test(segment[0]!))) out.push(<wbr key={index} />);
    out.push(segment);
  }
  return out;
}

export function FitAdd({ label, progress, disabledReason, onClick, children }: FitAddProps) {
  const { i18n } = useTranslation();
  const off = disabledReason != null || progress != null;
  return (
    <button
      type="button"
      className={styles.add}
      data-stub="FitAdd"
      aria-disabled={off || undefined}
      aria-busy={progress != null || undefined}
      title={disabledReason}
      onClick={() => !off && onClick()}
    >
      {progress == null ? (
        <KitGlyph name="icon_btn_common_add" size={26} />
      ) : (
        <span className={`${styles.pct} num`}>
          {Math.round(Math.min(1, Math.max(0, progress)) * 100)}
          <small>%</small>
        </span>
      )}
      <span className={styles.lb}>{wordBreaks(label, i18n.language)}</span>
      {children}
    </button>
  );
}
