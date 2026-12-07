import { useTranslation } from 'react-i18next';
import { InfoTip } from './InfoTip';
import styles from './Missing.module.css';

/** 字段级缺值：后台没有、没读到写「—」加可聚焦的 ⓘ；不适用写一个词，不写破折号。 */
export interface MissingProps {
  /** unsupported：后台不提供；failed：这次没读到；na：业务上本来就没有 */
  why: 'unsupported' | 'failed' | 'na';
  /** failed 时是原因；na 时是要写的词（不需要 / 无 / 未设置），默认「无」 */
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
    <span className={styles.missing} data-stub="Missing" data-why={why}>
      <span className={styles.dash}>—</span>
      <InfoTip label={t('missing.tipLabel')}>{why === 'unsupported' ? t('missing.unsupported') : t('readFailed', { reason: reason ?? t('missing.unknownReason') })}</InfoTip>
    </span>
  );
}
