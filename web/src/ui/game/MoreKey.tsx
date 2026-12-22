import type { MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import styles from './MoreKey.module.css';

/** 行尾「···」键：展开这一行的编辑或更多操作；字色随所在的行。 */
export interface MoreKeyProps {
  /** 读屏名称和悬停提示，默认「更多」 */
  label?: string;
  /** md：键值行；lg：点不加字距，键在点两边各宽 10（角色页面板）；bar：字号和行高随所在的深色条（面板头 bar）。md 和 bar 在行里和三点一样宽 */
  size?: 'md' | 'lg' | 'bar';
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
