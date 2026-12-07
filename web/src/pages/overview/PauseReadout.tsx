import { Trans, useTranslation } from 'react-i18next';
import { formatClock } from '../../domain';
import { Btn } from '../../ui';
import styles from './Page.module.css';

export interface PauseReadoutProps {
  /** Epoch ms when it ends; null = until turned off. */
  until: number | null;
  kind: string;
  now: number;
  onResume: () => void;
}

/** Standing readout「观察暂停 · 还剩 18 分 · 14:50 恢复 [现在恢复]」; no ring, the total is not stored. */
export function PauseReadout({ until, kind, now, onResume }: PauseReadoutProps) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const left = until == null ? null : Math.max(0, Math.ceil((until - now) / 60_000));
  return (
    <span className={styles.pause} role="status">
      <span>{kind}</span>
      <span className={styles.t2}>
        {until != null ? (
          <Trans t={t} i18nKey="pause.left" values={{ left: String(left), time: formatClock(until) }} components={{ num: <span className="num" /> }} />
        ) : (
          t('pause.manual')
        )}
      </span>
      <Btn variant="ghost" size="sm" onClick={onResume}>
        {t('pause.resume')}
      </Btn>
    </span>
  );
}
