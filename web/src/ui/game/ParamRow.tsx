import type { ReactNode } from 'react';
import styles from './ParamRow.module.css';

/** 检视栏的一行参数（.mg-kv） */
export interface ParamRowProps {
  name: ReactNode;
  value?: ReactNode;
  end?: ReactNode;
  edit?: boolean;
  'data-param'?: string;
}

export function ParamRow({ name, value, end, edit, ...data }: ParamRowProps) {
  return (
    <div className={styles.row} data-edit={edit || undefined} data-stub="ParamRow" {...data}>
      <span className={styles.name} title={typeof name === 'string' ? name : undefined}>
        {name}
      </span>
      {value != null && <span className={styles.value}>{value}</span>}
      {end != null && <span className={styles.end}>{end}</span>}
    </div>
  );
}
