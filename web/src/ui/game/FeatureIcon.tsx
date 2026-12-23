import type { CSSProperties } from 'react';
import { Icon, type IconName } from '../Icon';
import styles from './FeatureIcon.module.css';

/** Game sprite → the line icon drawn in its place without the game's sprites. */
const PLAIN = {
  sns_icon_chat: 'g-chat',
  icon_profile_voice: 'voice',
  btn_techtree: 'kernel',
  icon_dialogue: 'file',
  charfomation_icon: 'hub',
  mission_icon: 'g-task',
  icon_mouseinfo: 'hand',
  icon_magnifier: 'search',
  icon_common_live: 'eye',
  icon_explore: 'look',
  btn_hubdata: 'history',
  icon_btn_lv3_rotation: 'star',
  icon_settings_video: 'play',
  game_tool_icon: 'grid',
  icon_jump_btn_character: 'radio',
} as const satisfies Record<string, IconName>;

export type FeatureIconName = keyof typeof PLAIN;

/** 功能的游戏图标（基建科技树） */
export interface FeatureIconProps {
  /** 游戏贴图名；有 src 时不用 */
  name: FeatureIconName;
  src?: string | null;
  /** 贴图边长 px（各贴图在样机里的大小不同） */
  size: number;
  /** 方块：node 节点上的格、big 详情栏的格；不给就不画格 */
  tile?: 'node' | 'big';
  state: 'lit' | 'off' | 'lock';
}

export function FeatureIcon({ name, src, size, tile, state }: FeatureIconProps) {
  const icon = src ? (
    <span className={styles.icon} data-src="" style={{ width: size, height: size, '--fi-img': `url("${src}")` } as CSSProperties} />
  ) : (
    <span className={styles.icon} data-name={name} style={{ width: size, height: size, '--fi-img': `url('/game-ui/kit/${name}.png')` } as CSSProperties}>
      <Icon name={PLAIN[name]} size={size >= 28 ? 24 : size >= 20 ? 20 : 16} />
    </span>
  );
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
