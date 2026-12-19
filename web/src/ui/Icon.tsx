import { ICON_PATHS } from './iconPaths';
import styles from './Icon.module.css';

/** Icon names used across the app (prototype ICONS). */
export type IconName =
  | 'search'
  | 'plus'
  | 'close'
  | 'power'
  | 'chev'
  | 'chevd'
  | 'chevl'
  | 'back'
  | 'ext'
  | 'check'
  | 'more'
  | 'play'
  | 'stop'
  | 'pin'
  | 'sun'
  | 'moon'
  | 'folder'
  | 'eye'
  | 'refresh'
  | 'undo'
  | 'redo'
  | 'copy'
  | 'tool'
  | 'file'
  | 'mic'
  | 'side'
  | 'menu'
  | 'info'
  | 'help'
  | 'warn'
  | 'hand'
  | 'bell'
  | 'moonz'
  | 'grid'
  | 'user'
  | 'send'
  | 'look'
  | 'loc'
  | 'clock'
  | 'sync'
  | 'kernel'
  | 'keys'
  | 'voice'
  | 'hub'
  | 'privacy'
  | 'shield'
  | 'data'
  | 'tune'
  | 'settings'
  | 'redeem'
  | 'radio'
  | 'history'
  | 'del'
  | 'ok'
  | 'bolt'
  | 'upload'
  | 'star'
  | 'thumbup'
  | 'thumbdown'
  | 'ghost'
  | 'lock'
  | 'g-chat'
  | 'g-rename'
  | 'g-window'
  | 'g-nomem'
  | 'g-file'
  | 'g-memory'
  | 'g-task'
  | 'g-send'
  | 'g-plus'
  | 'g-fold'
  | 'g-shot'
  | 'g-image'
  | 'g-link'
  | 'g-quote'
  | 'g-trace'
  | 'd-overview'
  | 'd-proc'
  | 'd-render'
  | 'd-flow'
  | 'd-state';

/** 图标：Material Symbols Sharp 实心；装饰时 aria-hidden，独立表意时给 label。 */
export interface IconProps {
  /** 图标名 */
  name: IconName;
  /** 像素尺寸，默认 16 */
  size?: 12 | 14 | 15 | 16 | 20 | 24 | 32;
  /** 独立表意时的读屏文字；不给则 aria-hidden */
  label?: string;
}

export function Icon({ name, size = 16, label }: IconProps) {
  return (
    <svg
      className={styles.icon}
      data-stub="Icon"
      data-icon={name}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}
