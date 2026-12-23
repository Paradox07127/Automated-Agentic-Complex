import { useTranslation } from 'react-i18next';
import { Icon } from '../../ui';
import { ExpandRow } from '../../ui/game';
import styles from './Messages.module.css';

/** A tool call the topic's standing permission let through: a slim task plate. */
export function ToolRow({ label }: { label: string }) {
  const { t } = useTranslation('chat');
  return (
    <div className={styles.msg} data-kind="tool">
      <div className={styles.stack}>
        <div className={styles.tool}>
          <ExpandRow>
            <Icon name="tool" size={16} />
            <span className={styles.tl}>{label}</span>
          </ExpandRow>
          <p className={styles.tnote}>{t('tool.allowed')}</p>
        </div>
      </div>
    </div>
  );
}
