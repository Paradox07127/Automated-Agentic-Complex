import type { Ref } from 'react';
import { Icon } from '../Icon';
import styles from './CornerKey.module.css';

/** 角色页左下两键（游戏 charinfopanel 的 ExpandListButton 和 PreviewBtn） */
export interface CornerKeyProps {
  kind: 'list' | 'preview';
  label: string;
  onClick: () => void;
  expanded?: boolean;
  ref?: Ref<HTMLButtonElement>;
  'data-guide'?: string;
}

export function CornerKey({ kind, label, onClick, expanded, ref, ...rest }: CornerKeyProps) {
  return (
    <button
      ref={ref}
      type="button"
      className={styles.key}
      data-kind={kind}
      data-stub="CornerKey"
      aria-label={label}
      title={label}
      aria-haspopup={expanded === undefined ? undefined : 'dialog'}
      aria-expanded={expanded}
      onClick={onClick}
      {...rest}
    >
      {kind === 'list' && <span className={styles.face} aria-hidden="true" />}
      <span className={styles.light} aria-hidden="true" />
      <span className={styles.ic} aria-hidden="true">
        <Icon name={kind === 'list' ? 'grid' : 'search'} size={kind === 'list' ? 14 : 20} />
      </span>
    </button>
  );
}
