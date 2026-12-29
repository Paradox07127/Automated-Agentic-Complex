import { ICON_PATHS } from './iconPaths';
import styles from './Icon.module.css';

export type IconName = keyof typeof ICON_PATHS;

export interface IconProps {
  name: IconName;
  size?: 12 | 14 | 15 | 16 | 20 | 24 | 28 | 32;
}

export function Icon({ name, size = 16 }: IconProps) {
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
      aria-hidden
      focusable="false"
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}
