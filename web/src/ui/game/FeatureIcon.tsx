import type { CSSProperties } from 'react';
import { KitGlyph, type KitGlyphName } from './KitGlyph';
import styles from './FeatureIcon.module.css';

/** 功能的游戏图标（基建科技树） */
export interface FeatureIconProps {
  /** 游戏贴图名；有 src 时不用 */
  name: KitGlyphName;
  src?: string | null;
  /** 贴图边长 px（各贴图在样机里的大小不同） */
  size: number;
  /** 方块边长 px；不给就不画方块 */
  tile?: number;
  /** 方块外的一圈灰框 */
  framed?: boolean;
  state: 'lit' | 'off' | 'warn' | 'wait';
}

export function FeatureIcon({ name, src, size, tile, framed, state }: FeatureIconProps) {
  const icon = src ? <span className={styles.icon} data-src="" style={{ width: size, height: size, '--kg-img': `url("${src}")` } as CSSProperties} /> : <KitGlyph name={name} size={size} />;
  return (
    <span className={tile ? styles.tile : styles.bare} style={tile ? { width: tile, height: tile } : undefined} data-stub="FeatureIcon" data-framed={framed || undefined} data-state={state} aria-hidden="true">
      {icon}
    </span>
  );
}
