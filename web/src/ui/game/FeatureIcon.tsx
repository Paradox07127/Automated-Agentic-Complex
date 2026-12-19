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

/**
 * 功能的游戏图标（基建科技树）：游戏贴图当遮罩、取当前字色，按贴图名；没有游戏贴图时画同义的线框图标。
 * 放在方块里：node 是节点上 38 px 的深色格（底纹 deco_factechtree_line_bg），big 是详情栏 54 px 的格；
 * 开着的格黄底墨色，缺前提的图标压暗，node 格右下挂一枚橙色锁。
 */
export interface FeatureIconProps {
  /** 游戏贴图名 */
  name: FeatureIconName;
  /** 贴图边长 px（各贴图在样机里的大小不同） */
  size: number;
  /** 方块：node 节点上的格、big 详情栏的格 */
  tile: 'node' | 'big';
  /** lit 开着、off 关着、lock 缺前提 */
  state: 'lit' | 'off' | 'lock';
}

export function FeatureIcon({ name, size, tile, state }: FeatureIconProps) {
  return (
    <span className={styles.tile} data-stub="FeatureIcon" data-tile={tile} data-state={state} aria-hidden="true">
      <span className={styles.icon} data-name={name} style={{ width: size, height: size, '--fi-img': `url('/game-ui/kit/${name}.png')` } as CSSProperties}>
        <Icon name={PLAIN[name]} size={size >= 28 ? 24 : 20} />
      </span>
      {tile === 'node' && state === 'lock' && (
        <span className={styles.lock}>
          <Icon name="lock" size={12} />
        </span>
      )}
    </span>
  );
}
