import { useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import '../../i18n';
import { delayClip, useGameClip } from '../fx/useGameClip';
import styles from './IndexCell.module.css';

/** 百科列表行（游戏百科 TabCell）：46 高的浅灰板，右端一列斜纹；可选的左图标、名称、右端深色块里的计数；按下时换成百科的选中板、浅色字、左侧黄竖条；有待处理时右上一个红点菱形。给了 thumb 是衣柜格：上缩略图、下名字，选中时黄框加右上黄角勾。撑满所在的网格列。 */
export interface IndexCellProps {
  /** 左端图标；衣柜格不画 */
  icon?: ReactNode;
  /** 名称 */
  label: string;
  /** 右端计数；不给不画 */
  count?: number | string;
  /** 有待处理：右上红点，计数加粗 */
  pending?: boolean;
  /** 当前选中的分类 */
  pressed?: boolean;
  /** 在列里的序号：进场（wikiCellIn）每格晚 40 ms */
  i?: number;
  /** 缩略图：图片地址或节点；给了就是衣柜格 */
  thumb?: string | ReactNode;
  /** 名字右边的标签（如「MOD」的 Pill），在计数前 */
  tag?: ReactNode;
  /** 来源色条（底部一条）：own 黄、imported 蓝 */
  source?: 'own' | 'imported';
  onClick?: () => void;
}

export function IndexCell({ icon, label, count, pending, pressed = false, i, thumb, tag, source, onClick }: IndexCellProps) {
  const { t } = useTranslation('game');
  const ref = useRef<HTMLButtonElement>(null);
  const clip = useMemo(() => delayClip(gameClips.wikiCellIn, (i ?? 0) * 40), [i]);
  useGameClip(clip, ref, { autoplay: true });
  const card = thumb != null;
  const name = (
    <>
      <span className={styles.ct}>{label}</span>
      {tag != null && <span className={styles.tag}>{tag}</span>}
      {count != null && (
        <span className={`${styles.n} num`} data-count="">
          {count}
        </span>
      )}
    </>
  );
  return (
    <button
      ref={ref}
      type="button"
      className={styles.cell}
      data-g="cell"
      data-stub="IndexCell"
      aria-pressed={pressed}
      data-pend={pending || undefined}
      data-thumb={card || undefined}
      data-source={source}
      data-theme={pressed && !card ? 'dark' : undefined}
      onClick={onClick}
    >
      {card ? (
        <>
          <span className={styles.th}>{typeof thumb === 'string' ? <img src={thumb} alt="" /> : thumb}</span>
          {source && <i className={styles.src} aria-hidden="true" />}
          <span className={styles.foot}>{name}</span>
          {pressed && (
            <i className={styles.tick} data-tick="" aria-hidden="true">
              <svg viewBox="0 0 14 11" width="14" height="11" focusable="false">
                <path d="M1.5 5.5 5.5 9.5 12.5 1.5" fill="none" stroke="currentColor" strokeWidth="2.4" />
              </svg>
            </i>
          )}
        </>
      ) : (
        <>
          <i className={styles.yb} aria-hidden="true" />
          {icon != null && <span className={styles.ic}>{icon}</span>}
          {name}
          {source && <i className={styles.src} aria-hidden="true" />}
        </>
      )}
      {pending && <i className={styles.rd} role="img" aria-label={t('indexCell.pending')} />}
    </button>
  );
}
