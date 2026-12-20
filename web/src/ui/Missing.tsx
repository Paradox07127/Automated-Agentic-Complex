import { useTranslation } from 'react-i18next';
import { InfoTip } from './InfoTip';
import styles from './Missing.module.css';

/** 字段级缺值：后台没有写「—」加可聚焦的 ⓘ；不适用写一个词，不写破折号。 */
export interface MissingProps {
  /** unsupported：后台不提供；na：业务上本来就没有 */
  why: 'unsupported' | 'na';
  /** na 时是要写的词（不需要 / 无 / 未设置），默认「无」 */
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
