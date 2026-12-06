import { useId, useLayoutEffect, useRef } from 'react';
import { gameClips } from '../../design/gameClips.generated';
import { Icon, type IconName } from '../Icon';
import { playClip } from '../ToggleClip';
import styles from './RailCell.module.css';

/** 最右竖栏格（游戏 CharInfo 菜单格）：深灰半透明毛玻璃方格，左上一小段条码，白图标和名字；当前格白底、左缘 5 px 黄条、向左伸出 8 px、右下黑角。悬停底板向左伸出并变亮，按下收回，松开重放悬停。高度取 `--rail-cell`（默认 64 px）。 */
export interface RailCellProps {
  /** 名字 */
  label: string;
  icon: IconName;
  /** 顶带下右侧的微型英文（画在伪元素里，不进按钮的文字） */
  micro?: string;
  /** 当前分区：aria-current=page */
  current?: boolean;
  /** 有待处理的事（未保存的改动）：右上角一个橙色菱形，读屏读「有改动」 */
  mark?: boolean;
  onClick?: () => void;
}

export function RailCell({ label, icon, micro, current = false, mark = false, onClick }: RailCellProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const id = useId();
  // charMenuSelectIn on the cell that becomes current (white plate slides out, icon and deco fade in); charMenuSelectOut on the one that stops being it.
  const was = useRef(current);
  useLayoutEffect(() => {
    if (was.current === current) return;
    was.current = current;
    playClip(current ? gameClips.charMenuSelectIn : gameClips.charMenuSelectOut, ref.current);
  }, [current]);

  return (
    <button ref={ref} type="button" className={styles.cell} data-stub="RailCell" aria-current={current ? 'page' : undefined} aria-describedby={mark ? `${id}-mark` : undefined} onClick={onClick}>
      <span className={styles.plate} aria-hidden="true" />
      <span className={styles.light} aria-hidden="true" />
      <span className={styles.sel} data-g="plate" aria-hidden="true" />
      <span className={styles.band} data-micro={micro} data-g={current ? 'deco' : undefined} aria-hidden="true" />
      <span className={styles.ic} data-g={current ? 'icon' : undefined}>
        <Icon name={icon} size={20} />
      </span>
      <span className={styles.label}>{label}</span>
      {mark && (
        <>
          <i className={styles.dia} aria-hidden="true" />
          <span id={`${id}-mark`} hidden>
            有改动
          </span>
        </>
      )}
    </button>
  );
}

export const RailCellDemos: Array<{ name: string; props: RailCellProps }> = [
  { name: 'normal', props: { label: '外观', icon: 'look', micro: 'Look' } },
  { name: 'current', props: { label: '动作', icon: 'play', micro: 'Mot', current: true } },
  { name: 'mmd', props: { label: 'MMD', icon: 'file', micro: 'Mmd' } },
];
