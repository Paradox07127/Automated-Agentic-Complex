import { useTranslation } from 'react-i18next';
import { Pill } from '../../ui';
import styles from './DeskTag.module.css';

/** 「在桌面」：她是桌面上的那个角色；总览名牌和全部角色列表共用这一个任务蓝的签。 */
export function DeskTag() {
  const { t } = useTranslation('character');
  return (
    <span className={styles.desk}>
      <Pill tone="mission" title={t('name.deskTitle')}>
        {t('manage.tag.desk')}
      </Pill>
    </span>
  );
}
