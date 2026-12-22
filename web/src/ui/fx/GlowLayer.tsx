import type { CSSProperties, ReactNode } from 'react';
import { toneVar } from './tone';
import styles from './GlowLayer.module.css';

/** 加色光层（plus-lighter）：叠在内容上发光，对应游戏的 bloom 贴图和加色材质。 */
export interface GlowLayerProps {
  /** 宽 px */
  w: number;
  /** 高 px */
  h: number;
  /** 不透明度，默认 1（游戏左光晕 0.6、右光晕 0.35） */
  opacity?: number;
  /** data-g 键，给 useGameClip 驱动 */
  g?: string;
  /** 被照亮的内容 */
  children?: ReactNode;
}

export function GlowLayer({ w, h, opacity = 1, g, children }: GlowLayerProps) {
  const style = { width: w, height: h, '--glow-c': toneVar('white') } as CSSProperties;
  return (
    <span className={styles.root} style={style} data-stub="GlowLayer">
      {children}
      <span className={styles.glow} style={{ opacity }} data-g={g} aria-hidden="true" />
    </span>
  );
}
