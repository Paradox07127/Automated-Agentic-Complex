import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { MoreKey } from './MoreKey';
import styles from './DocRow.module.css';

/** 档案行（角色 › 设定 .cr-f） */
export interface DocRowProps {
  label: string;
  value: ReactNode;
  changed?: boolean;
  editing?: boolean;
  onMore?: () => void;
}

export function DocRow({ label, value, changed, editing, onMore }: DocRowProps) {
  const { t } = useTranslation(['game', 'common']);
  return (
    <div className={styles.row} data-stub="DocRow" data-editing={editing || undefined}>
      <span className={styles.k}>{label}</span>
      <div className={styles.v}>{value}</div>
      <span className={styles.r}>
        {!editing && changed && <span className={styles.tag}>{t('changed')}</span>}
        {!editing && onMore && (
          <span className={styles.more}>
            <MoreKey onClick={onMore} />
          </span>
        )}
      </span>
    </div>
  );
}
