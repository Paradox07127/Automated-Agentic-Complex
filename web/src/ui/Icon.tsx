import type { CSSProperties } from 'react';
import { ICON_PATHS } from './iconPaths';
import { ICON_SPRITES } from './iconSprites';
import styles from './Icon.module.css';

export type IconName = keyof typeof ICON_PATHS;

export interface IconProps {
  name: IconName;
  size?: number;
}

/** In a build with the game's sprites an icon of ICON_SPRITES shows its sprite, else its path. */
export function Icon({ name, size = 16 }: IconProps) {
  return (
    <svg
      className={styles.icon}
      data-stub="Icon"
      data-icon={name}
      data-sprite={ICON_SPRITES.has(name) || undefined}
      style={ICON_SPRITES.has(name) ? ({ '--sprite': `url('/game-ui/icon/${name}.png')` } as CSSProperties) : undefined}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      aria-hidden
      focusable="false"
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}
