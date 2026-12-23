import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './DocRow.module.css';

/** 档案行（角色 › 设定 .cr-f） */
export interface DocRowProps {
  label: string;
  value: ReactNode;
  changed?: boolean;
  editing?: boolean;
  /** ··· at the row's end */
  menu?: ReactNode;
}

export function DocRow({ label, value, changed, editing, menu }: DocRowProps) {
  const { t } = useTranslation(['game', 'common']);
  return (
    <div className={styles.row} data-stub="DocRow" data-editing={editing || undefined}>
      <span className={styles.k}>{label}</span>
      <div className={styles.v}>{value}</div>
      <span className={styles.r}>
        {!editing && changed && <span className={styles.tag}>{t('changed')}</span>}
        {!editing && menu && <span className={styles.more}>{menu}</span>}
      </span>
    </div>
  );
}
