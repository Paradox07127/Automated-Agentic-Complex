import { useId, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { gameClips } from '../../design/gameClips.generated';
import { Icon } from '../Icon';
import { startClip } from '../ToggleClip';
import { KitGlyph, type KitGlyphName } from './KitGlyph';
import styles from './RailCell.module.css';

/** 最右竖栏格（游戏 CharInfo 菜单格）：不透明深灰方格，左上白色游戏图标、左下名字、右上一小段条码；当前格白底、左缘 4 px 黄条、右下黑角。悬停底板向左伸出并变亮，按下收回，松开重放悬停。宽度随容器，高度取 `--rail-cell`（默认 60 px）。 */
export interface RailCellProps {
  /** 名字 */
  label: string;
  /** 游戏图标（贴图名） */
  icon: KitGlyphName;
  /** 当前分区：aria-current=page */
  current?: boolean;
  /** 有待处理的事（未保存的改动）：右上角一个橙色菱形，读屏读「有改动」 */
  mark?: boolean;
  /** 功能关着：值为原因（悬停和读屏都给）；画锁、格子暗一级，仍可点（去开启） */
  dormant?: string | undefined;
  onClick?: () => void;
}

export function RailCell({ label, icon, current = false, mark = false, dormant, onClick }: RailCellProps) {
  const { t } = useTranslation('game');
  const ref = useRef<HTMLButtonElement>(null);
  const id = useId();
  // charMenuSelectIn on the cell that becomes current (white plate slides out, icon and deco fade in); charMenuSelectOut on the one that stops being it.
  const was = useRef(current);
  useLayoutEffect(() => {
    if (was.current === current) return;
    was.current = current;
    startClip(current ? gameClips.charMenuSelectIn : gameClips.charMenuSelectOut, ref.current);
  }, [current]);

  return (
    <button ref={ref} type="button" className={styles.cell} data-stub="RailCell" aria-current={current ? 'page' : undefined} aria-describedby={mark ? `${id}-mark` : undefined} aria-description={dormant} title={dormant} data-dormant={dormant ? '' : undefined} onClick={onClick}>
      <span className={styles.plate} aria-hidden="true" />
      <span className={styles.light} aria-hidden="true" />
      <span className={styles.sel} data-g="plate" aria-hidden="true" />
      <span className={styles.band} data-g={current ? 'deco' : undefined} aria-hidden="true" />
      <span className={styles.ic} data-g={current ? 'icon' : undefined}>
        {dormant ? <Icon name="lock" size={20} /> : <KitGlyph name={icon} size={20} />}
      </span>
      <span className={styles.label} data-label="">{label}</span>
      {mark && (
        <>
          <i className={styles.dia} aria-hidden="true" />
          <span id={`${id}-mark`} hidden>
            {t('hasChanges')}
          </span>
        </>
      )}
    </button>
  );
}
