import { useTranslation } from 'react-i18next';
import { formatDuration } from '../../domain';
import { MINUTE } from '../../domain/units';
import styles from './WaitMeter.module.css';

/** 等待计量：提问卡用 3 格（<5 分、5–30 分、>30 分），attention 色，保留文字。 */
export interface WaitMeterProps {
  /** 开始等待的时间（epoch ms） */
  since: number;
  /** 当前时间 */
  now: number;
}

/** Filled cells for a wait: 1 under 5 minutes, 2 up to 30 minutes, 3 beyond. */
function waitLevel(ms: number): 1 | 2 | 3 {
  if (ms < 5 * MINUTE) return 1;
  if (ms <= 30 * MINUTE) return 2;
  return 3;
}

export function WaitMeter({ since, now }: WaitMeterProps) {
  const { t } = useTranslation('features');
  const waited = Math.max(0, now - since);
  const level = waitLevel(waited);
  const text = formatDuration(waited);
  return (
    <span data-stub="WaitMeter" className={styles.root} role="img" aria-label={t('approval.wait.label', { duration: text, level })}>
      <span className={styles.cells} aria-hidden="true">
        {[1, 2, 3].map((i) => (
          <i key={i} className={i <= level ? styles.on : undefined} />
        ))}
      </span>
      <span className={styles.text}>{t('approval.wait.text', { duration: text })}</span>
    </span>
  );
}
