import type { CSSProperties, ReactElement } from 'react';
import { Icon, type IconName } from '../Icon';
import styles from './KitGlyph.module.css';

/** Game sprite → the line icon drawn in its place without the game's sprites (null: a decoration, nothing in its place). Keys other
 *  than the first four are the sprite's file name. */
const PLAIN = {
  mission: 'g-task',
  narrate: 'file',
  hubdata: 'grid',
  location: 'pin',
  charinfo_icon: 'user',
  backpack_icon: 'look',
  icon_profile_barbell: 'play',
  icon_profile_voice_2: 'voice',
  icon_profile_record_2: 'file',
  icon_jump_btn_character: 'radio',
  icon_setting_voicemanage: 'mic',
  icon_hide: 'eye',
  ui_main_menu_option_btn: 'tune',
  icon_sns_chat_emoticon: 'user',
  icon_explore: 'bolt',
  icon_settings_video: 'sun',
  icon_settings_account: 'privacy',
  icon_settings_key: 'keys',
  icon_settings_other: 'info',
  icon_settings_computer: 'tool',
  ui_main_menu_notice_btn: 'bell',
  ui_main_menu_mail_btn: 'mail',
  icon_profile_voice: 'voice',
  sns_icon_chat: 'g-chat',
  adventurebook_icon: 'sun',
  deco_assembly07: null,
  watch_electricity_icon: 'bolt',
  icon_btn_lv3_warn: 'warn',
  icon_charinfo: 'user',
  icon_mail_star: 'star',
  icon_lock_01: 'lock',
  sns_icon: 'g-chat',
  sns_emojichangeicon: 'g-chat',
  ui_main_menu_date_btn: 'clock',
  icon_settings_audio: 'voice',
  icon_mission_complet: 'check',
} as const satisfies Record<string, IconName | null>;

export type KitGlyphName = keyof typeof PLAIN;

/** Whether an icon name is a game sprite's (no line icon shares a name with one). */
export const isKitGlyph = (name: string): name is KitGlyphName => Object.hasOwn(PLAIN, name);

/** The four first names' sprite files. */
const FILE: Partial<Record<KitGlyphName, string>> = { mission: 'mission_icon', narrate: 'narrate_icon', hubdata: 'btn_hubdata', location: 'deco_mission_location' };

/** 游戏小图标（贴图当遮罩，取当前字色）：mission 任务格的任务图标、narrate 文档、hubdata 表格数据、location 任务的位置标，其余按游戏贴图名（角色页入口格、页签、设置页签的图标）。没有游戏贴图时画同义的线框图标。deco_assembly07 是页名「// 任务」上方的刻线（32×8，灰），贴在所在行的顶上、不占宽，没有游戏贴图时不画。 */
export interface KitGlyphProps {
  /** 哪一个图标 */
  name: KitGlyphName;
  /** 边长 px，默认 25 */
  size?: number;
  /** 高 px，不给时等于 size（瘦长的图标，如 location 13×18） */
  height?: number;
  /** 读屏名称；不给时读屏跳过 */
  label?: string;
  /** 没有游戏贴图时画的 svg，取代上表的线框图标（部件自己原来的图形） */
  plain?: ReactElement;
}

export function KitGlyph({ name, size = 25, height = size, label, plain }: KitGlyphProps) {
  return (
    <span
      className={styles.glyph}
      data-stub="KitGlyph"
      data-name={name}
      style={{ width: size, height, '--kg-img': `url('/game-ui/kit/${FILE[name] ?? name}.png')` } as CSSProperties}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {plain ?? (PLAIN[name] && <Icon name={PLAIN[name]} size={size >= 28 ? 32 : size >= 20 ? 20 : size >= 16 ? 16 : 12} />)}
    </span>
  );
}

/** A game sprite's name draws its KitGlyph, a line icon's name the Icon, both at `size`. */
export function GlyphOrIcon({ name, size }: { name: IconName | KitGlyphName; size: 16 | 20 }) {
  return isKitGlyph(name) ? <KitGlyph name={name} size={size} /> : <Icon name={name} size={size} />;
}
