import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import '../../i18n';
import { CharacterArt } from '../CharacterArt';
import { delayClip, useGameClip } from '../fx/useGameClip';
import { Pill } from '../Pill';
import styles from './FitCell.module.css';

/** 衣柜格（游戏道具格 .cr-fit）：166 高深色格，上面 128 高的缩略图（没有图时是立绘的空缩略图），图下 3 px 来源色条（自带黄、导入蓝），
 *  左下白字名字，导入的在缩略图右下一枚蓝色「MOD」Pill；穿着的那格黄框加右上黄角勾；有待处理时右上红点。撑满所在的网格列。 */
export interface FitCellProps {
  /** 名字 */
  label: string;
  /** 缩略图地址；不给或读不出来时画空缩略图 */
  thumb?: string | undefined;
  /** 来源色条：own 黄、imported 蓝 */
  source: 'own' | 'imported';
  /** 缩略图右下的来源标（「MOD」） */
  mark?: string;
  /** 穿着的那一格 */
  pressed?: boolean;
  /** 有待处理：右上红点 */
  pending?: boolean;
  /** 在格子里的序号：进场每格晚 40 ms */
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
      {pressed && <i className={styles.tick} data-tick="" aria-hidden="true" />}
      {pending && <i className={styles.rd} role="img" aria-label={t('indexCell.pending')} />}
    </button>
  );
}

/** 衣柜最后一格（.cr-fit.add）：浅色半透明格、细描边，居中一个加号和一行字；正在导入时加号换成百分比。 */
export interface FitAddProps {
  /** 一行字（「导入外观模组」） */
  label: string;
  /** 0–1：正在导入的进度；不给是空闲 */
  progress?: number | undefined;
  /** 灰掉时说明原因（读屏和悬停） */
  disabledReason?: string | undefined;
  onClick: () => void;
  /** 额外的内容（进度行下的阶段名） */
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
        <i className={styles.plus} aria-hidden="true" />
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
