import type { CSSProperties } from 'react';
import { Icon } from '../Icon';
import { KitGlyph, type KitGlyphName } from './KitGlyph';
import styles from './FeatureIcon.module.css';

/** 功能的游戏图标（基建科技树） */
export interface FeatureIconProps {
  /** 游戏贴图名；有 src 时不用 */
  name: KitGlyphName;
  src?: string | null;
  /** 贴图边长 px（各贴图在样机里的大小不同） */
  size: number;
  /** 方块：node 节点上的格、big 详情栏的格；不给就不画格 */
  tile?: 'node' | 'big';
  state: 'lit' | 'off' | 'lock';
}

export function FeatureIcon({ name, src, size, tile, state }: FeatureIconProps) {
  const icon = src ? <span className={styles.icon} data-src="" style={{ width: size, height: size, '--kg-img': `url("${src}")` } as CSSProperties} /> : <KitGlyph name={name} size={size} />;
  return (
    <span className={tile ? styles.tile : styles.bare} data-stub="FeatureIcon" data-tile={tile} data-state={state} aria-hidden="true">
      {icon}
      {tile === 'node' && state === 'lock' && (
        <span className={styles.lock}>
          <Icon name="lock" size={12} />
        </span>
      )}
    </span>
  );
}
