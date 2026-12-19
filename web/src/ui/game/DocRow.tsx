import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { MoreKey } from './MoreKey';
import styles from './DocRow.module.css';

/** 档案行（角色 › 设定 .cr-f）：键 70 宽、下面一小段条码，正文整段左对齐能换行，行尾「已改」标和「···」。editing 时整行淡黄、左边黄条，正文位换成页面给的输入框。 */
export interface DocRowProps {
  /** 键（称呼你、身份…） */
  label: string;
  /** 正文；editing 时放输入框 */
  value: ReactNode;
  /** 改过角色包原文：行尾「已改」 */
  changed?: boolean;
  /** 正在改这一行 */
  editing?: boolean;
  /** 行尾「···」（恢复角色包原文等） */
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
