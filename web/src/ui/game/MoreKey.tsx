import type { MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './MoreKey.module.css';

/** 行尾「···」键 */
export interface MoreKeyProps {
  label?: string;
  /** disc：标题带上的 32 px 黑色圆键 */
  size?: 'md' | 'lg' | 'bar' | 'disc';
  /** 按下后开着菜单：aria-expanded，并带 aria-haspopup=menu；不给时不是菜单键 */
  expanded?: boolean;
  onPointerDown?: () => void;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
}

export function MoreKey({ label, size = 'md', expanded, onPointerDown, onClick }: MoreKeyProps) {
  const { t } = useTranslation('common');
  const name = label ?? t('actions.more');
  return (
    <span className={styles.more} data-stub="MoreKey" data-size={size}>
      <button type="button" aria-label={name} title={name} aria-haspopup={expanded === undefined ? undefined : 'menu'} aria-expanded={expanded} onPointerDown={onPointerDown} onClick={onClick}>
        {'···'}
      </button>
    </span>
  );
}
