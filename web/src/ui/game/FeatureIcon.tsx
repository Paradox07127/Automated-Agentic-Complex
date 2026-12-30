import type { CSSProperties } from 'react';
import { Icon, type IconName } from '../Icon';
import styles from './FeatureIcon.module.css';

/** 功能的图标 */
export interface FeatureIconProps {
  /** 有 src 时不用 */
  name: IconName;
  src?: string | null;
  /** 图标边长 px */
  size: number;
  /** 方块边长 px；不给就不画方块 */
  tile?: number;
  /** 方块外的一圈灰框 */
  framed?: boolean;
  state: 'lit' | 'off' | 'warn' | 'wait';
}

export function FeatureIcon({ name, src, size, tile, framed, state }: FeatureIconProps) {
  const icon = src ? <span className={styles.icon} data-src="" style={{ width: size, height: size, '--kg-img': `url("${src}")` } as CSSProperties} /> : <Icon name={name} size={size} />;
  return (
    <span className={tile ? styles.tile : styles.bare} style={tile ? { width: tile, height: tile } : undefined} data-stub="FeatureIcon" data-framed={framed || undefined} data-state={state} aria-hidden="true">
      {icon}
    </span>
  );
}
