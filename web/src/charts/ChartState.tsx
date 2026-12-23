import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import '../i18n';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import styles from './ChartState.module.css';

export type ChartStatus = 'ok' | 'loading' | 'empty' | 'error' | 'disconnected';

export interface ChartStateProps {
  state: 'ok' | 'empty' | 'disconnected';
  emptyText: ReactNode;
  /** 断开时，旧数据的时间（epoch ms） */
  stoppedAt?: number;
  children: ReactNode;
}

export function ChartState({ state, emptyText, stoppedAt, children }: ChartStateProps) {
  const { t } = useTranslation(['charts', 'common']);
  return (
    <div data-stub="ChartState" data-state={state} className={styles.root}>
      {state === 'empty' && (
        <p className={styles.empty}>
          <svg className={styles.glyph} width={10} height={10} viewBox="0 0 10 10" aria-hidden="true">
            <circle cx="5" cy="5" r="2" fill="currentColor" />
          </svg>
          {emptyText}
        </p>
      )}
      {state === 'disconnected' && (
        <p role="status" className={styles.offline}>
          <svg className={styles.glyph} width={10} height={10} viewBox="0 0 10 10" aria-hidden="true">
            <rect x="1.5" y="1.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.2" />
          </svg>
          <span>
            {t('common:status.disconnected')}
            {stoppedAt != null && (
              <>
                {' │ '}
                <Trans t={t} i18nKey="state.dataAt" values={{ time: formatClock(stoppedAt) }} components={{ num: <span className={styles.num} /> }} />
              </>
            )}
          </span>
        </p>
      )}
      {state !== 'empty' && <div data-stale={state === 'disconnected' || undefined}>{children}</div>}
    </div>
  );
}
