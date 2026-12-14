import { useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import '../../i18n';
import { delayClip, useGameClip } from '../fx/useGameClip';
import styles from './IndexCell.module.css';

/** 百科索引格（游戏百科 TabCell）：46 高的浮起板子，左图标、名称、右端计数；按下时深色板、黄竖条、黄图标；有待处理时右上一个红点菱形。 */
export interface IndexCellProps {
  /** 左端图标 */
  icon: ReactNode;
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
  onClick?: () => void;
}

export function IndexCell({ icon, label, count, pending, pressed = false, i, onClick }: IndexCellProps) {
  const { t } = useTranslation('game');
  const ref = useRef<HTMLButtonElement>(null);
  const clip = useMemo(() => delayClip(gameClips.wikiCellIn, (i ?? 0) * 40), [i]);
  useGameClip(clip, ref, { autoplay: true });
  return (
    <button
      ref={ref}
      type="button"
      className={styles.cell}
      data-g="cell"
      data-stub="IndexCell"
      aria-pressed={pressed}
      data-pend={pending || undefined}
      data-theme={pressed ? 'dark' : undefined}
      onClick={onClick}
    >
      <i className={styles.yb} aria-hidden="true" />
      <span className={styles.ic}>{icon}</span>
      <span className={styles.ct}>{label}</span>
      {count != null && (
        <span className={`${styles.n} num`} data-count="">
          {count}
        </span>
      )}
      {pending && <i className={styles.rd} role="img" aria-label={t('indexCell.pending')} />}
    </button>
  );
}
