import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import '../i18n';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import { ShapeGlyph } from './StateMark';
import styles from './ChartState.module.css';

/** Data state of one chart. `error` and `disconnected` keep the last data visible. */
export type ChartStatus = 'ok' | 'loading' | 'empty' | 'error' | 'disconnected';

/** 图表外壳：空态写原因；断开时旧数据照常显示，只加时间签「hh:mm 的数据」。 */
export interface ChartStateProps {
  /** 当前状态 */
  state: 'ok' | 'empty' | 'disconnected';
  /** 空态文案：写原因和下一步，不写「暂无数据」；可带一个按钮 */
  emptyText: ReactNode;
  /** 断开时，旧数据的时间（epoch ms） */
  stoppedAt?: number;
  /** 图本体；断开时仍渲染（旧数据） */
  children: ReactNode;
}

export function ChartState({ state, emptyText, stoppedAt, children }: ChartStateProps) {
  const { t } = useTranslation(['charts', 'common']);
  const tag = stoppedAt != null && (
    <>
      {' │ '}
      <Trans t={t} i18nKey="state.dataAt" values={{ time: formatClock(stoppedAt) }} components={{ num: <span className={styles.num} /> }} />
    </>
  );
  return (
    <div data-stub="ChartState" data-state={state} className={styles.root}>
      {state === 'empty' && (
        <p className={styles.empty}>
          <ShapeGlyph shape="dot" token="--ef-text-3" />
          {emptyText}
        </p>
      )}
      {state === 'disconnected' && (
        <p role="status" className={styles.offline}>
          <ShapeGlyph shape="hollow-square" token="--ef-text-3" />
          <span>{t('common:status.disconnected')}{tag}</span>
        </p>
      )}
      {(state === 'ok' || state === 'disconnected') && (
        <div data-stale={state !== 'ok' || undefined}>{children}</div>
      )}
    </div>
  );
}
