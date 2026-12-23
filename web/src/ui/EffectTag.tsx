import { useTranslation } from 'react-i18next';
import styles from './EffectTag.module.css';

export function EffectTag() {
  const { t } = useTranslation('ui');
  return (
    <span className={styles.tag} data-stub="EffectTag" title={t('effectTag.character.pendingTitle')}>
      <span aria-hidden="true">⟳</span>
      {t('effectTag.character.name')}
      <span className={styles.pending}>│ {t('effectTag.pending')}</span>
    </span>
  );
}
