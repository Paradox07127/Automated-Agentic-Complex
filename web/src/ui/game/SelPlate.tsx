import type { ReactNode } from 'react';
import styles from './SelPlate.module.css';

/** 选中项的说明条（样机 .cr-sel） */
export interface SelPlateProps {
  title: string;
  sub?: string;
  source: 'own' | 'imported';
  actions?: ReactNode;
}

export function SelPlate({ title, sub, source, actions }: SelPlateProps) {
  return (
    <div className={styles.plate} data-stub="SelPlate" data-source={source}>
      <div className={styles.tx}>
        <b title={title}>{title}</b>
        {sub != null && <small title={sub}>{sub}</small>}
      </div>
      {actions}
    </div>
  );
}
