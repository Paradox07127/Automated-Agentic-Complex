import type { CSSProperties } from 'react';
import { toneVar, type FxTone } from './tone';
import styles from './RadialFill.module.css';

/** 径向填充（游戏 Image filled radial360）：conic-gradient 遮罩按 --fill 露出一段弧；game clip 的 --fill 轨可以直接驱动。 */
export interface RadialFillProps {
  /** 填充比例 0–1 */
  amount: number;
  /** 直径 px */
  size: number;
  /** 起点，游戏 Origin360：bottom 0、right 1、top 2、left 3；默认 top */
  origin?: 'bottom' | 'right' | 'top' | 'left';
  /** 环宽 px；不给时填满整个圆 */
  thickness?: number;
  /** 颜色，默认 ring-yellow */
  tone?: FxTone;
  /** data-g 键，给 useGameClip 驱动 --fill */
  g?: string;
}

const FROM = { top: '0deg', right: '90deg', bottom: '180deg', left: '270deg' } as const;

export function RadialFill({ amount, size, origin = 'top', thickness, tone = 'ring-yellow', g }: RadialFillProps) {
  const style = {
    '--fill': amount,
    '--fill-from': FROM[origin],
    '--fill-c': toneVar(tone),
    '--fill-thick': thickness ? `${thickness}px` : '100%',
    width: size,
    height: size,
  } as CSSProperties;
  return <span className={styles.fill} style={style} data-stub="RadialFill" data-g={g} aria-hidden="true" />;
}
