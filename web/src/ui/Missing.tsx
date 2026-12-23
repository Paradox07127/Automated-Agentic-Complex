import { useTranslation } from 'react-i18next';
import { InfoTip } from './InfoTip';
import styles from './Missing.module.css';

export interface MissingProps {
  why: 'unsupported' | 'na';
  reason?: string;
}

export function Missing({ why, reason }: MissingProps) {
  const { t } = useTranslation('ui');
  if (why === 'na') {
    return (
      <span className={styles.word} data-stub="Missing" data-why="na">
        {reason ?? t('missing.none')}
      </span>
    );
  }
  return (
    <span className={styles.missing} data-stub="Missing" data-why="unsupported">
      <span className={styles.dash}>—</span>
      <InfoTip label={t('missing.tipLabel')}>{t('missing.unsupported')}</InfoTip>
    </span>
  );
}
