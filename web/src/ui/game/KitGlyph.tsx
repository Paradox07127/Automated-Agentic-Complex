import type { CSSProperties } from 'react';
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
  ui_main_menu_option_btn: 'tune',
  icon_sns_chat_emoticon: 'user',
  icon_sns_chat_06: 'g-window',
  icon_explore: 'bolt',
  icon_settings_video: 'sun',
  icon_settings_account: 'privacy',
  icon_settings_key: 'keys',
  icon_settings_other: 'info',
  icon_settings_computer: 'monitor',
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
  charfomation_icon: 'hub',
  wiki_icon: 'look',
  wiki_magnifying_glass: 'search',
  btn_techtree: 'kernel',
  icon_dialogue: 'file',
  icon_mouseinfo: 'hand',
  icon_magnifier: 'search',
  icon_common_live: 'eye',
  icon_btn_lv3_rotation: 'star',
  game_tool_icon: 'grid',
  icon_btn_common_add: 'plus',
  icon_settings_warning: 'warn',
  icon_charformationmark: 'hub',
  icon_fulllist: 'grid',
  tab_secmenu_icon_01: 'search',
} as const satisfies Record<string, IconName | null>;

export type KitGlyphName = keyof typeof PLAIN;

/** Whether an icon name is a game sprite's (no line icon shares a name with one). */
export const isKitGlyph = (name: string): name is KitGlyphName => Object.hasOwn(PLAIN, name);

/** The four first names' sprite files. */
const FILE: Partial<Record<KitGlyphName, string>> = { mission: 'mission_icon', narrate: 'narrate_icon', hubdata: 'btn_hubdata', location: 'deco_mission_location' };

/** 游戏小图标（贴图当遮罩，取当前字色） */
export interface KitGlyphProps {
  name: KitGlyphName;
  /** 边长 px，默认 25 */
  size?: number;
  /** 高 px，不给时等于 size（瘦长的图标，如 location 13×18） */
  height?: number;
}

export function KitGlyph({ name, size = 25, height = size }: KitGlyphProps) {
  return (
    <span
      className={styles.glyph}
      data-stub="KitGlyph"
      data-name={name}
      style={{ width: size, height, '--kg-img': `url('/game-ui/kit/${FILE[name] ?? name}.png')` } as CSSProperties}
      aria-hidden="true"
    >
      {PLAIN[name] && <Icon name={PLAIN[name]} size={size >= 28 ? 32 : size >= 20 ? 20 : size >= 16 ? 16 : 12} />}
    </span>
  );
}

/** A game sprite's name draws its KitGlyph, a line icon's name the Icon, both at `size`. */
export function GlyphOrIcon({ name, size }: { name: IconName | KitGlyphName; size: 16 | 20 }) {
  return isKitGlyph(name) ? <KitGlyph name={name} size={size} /> : <Icon name={name} size={size} />;
}
