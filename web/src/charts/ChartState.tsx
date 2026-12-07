import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import '../i18n';
import { formatClock } from '../domain';
import { InfoTip, SkelShapes } from '../ui';
import { ShapeGlyph } from './StateMark';
import styles from './ChartState.module.css';

/** Data state of one chart. `error` and `disconnected` keep the last data visible. */
export type ChartStatus = 'ok' | 'loading' | 'empty' | 'error' | 'disconnected';

/** 图表四态外壳：加载骨架；空态写原因；出错和断开时旧数据照常显示，只加时间签「hh:mm 的数据」。 */
export interface ChartStateProps {
  /** 当前状态 */
  state: ChartStatus;
  /** 空态文案：写原因和下一步，不写「暂无数据」；可带一个按钮 */
  emptyText: ReactNode;
  /** 出错或断开时，旧数据的时间（epoch ms） */
  stoppedAt?: number;
  /** 出错时的重试 */
  onRetry?: () => void;
  /** 骨架高度 px，和正常态一致 */
  height?: number;
  /** 图依赖的后端字段编号：接原生桥时还没有数据，图换成「—」加 ⓘ「后台暂不提供」；假桥照常画 mock 数据 */
  need?: number;
  /** 图本体；出错和断开时仍渲染（旧数据） */
  children: ReactNode;
}

/** No native bridge injected: the data comes from the fake bridge's mocks. */
const isMock = () => typeof window !== 'undefined' && window.agenticComplex == null;

export function ChartState({ state, emptyText, stoppedAt, onRetry, height, need, children }: ChartStateProps) {
  const { t } = useTranslation(['charts', 'common']);
  const tag = stoppedAt != null && (
    <>
      {' │ '}
      <Trans t={t} i18nKey="state.dataAt" values={{ time: formatClock(stoppedAt) }} components={{ num: <span className={styles.num} /> }} />
    </>
  );
  if (need != null && !isMock()) {
    return (
      <div data-stub="ChartState" data-state="missing" className={styles.root}>
        <p className={styles.missing}>
          <span className={styles.num}>—</span>
          <InfoTip>{t('state.unsupported')}</InfoTip>
        </p>
      </div>
    );
  }
  return (
    <div data-stub="ChartState" data-state={state} className={styles.root} aria-busy={state === 'loading' || undefined}>
      {state === 'loading' && (
        <div className={styles.skel} style={{ minHeight: height ?? 32 }}>
          <SkelShapes shape="chart" />
        </div>
      )}
      {state === 'empty' && (
        <p className={styles.empty}>
          <ShapeGlyph shape="dot" token="--ef-text-3" />
          {emptyText}
        </p>
      )}
      {state === 'error' && (
        <p role="alert" className={styles.error}>
          <ShapeGlyph shape="square" token="--ef-state-failed" />
          <span>{t('state.failed')}{tag}</span>
          {onRetry && (
            <button type="button" className={styles.retry} onClick={onRetry}>
              {t('common:actions.retry')}
            </button>
          )}
        </p>
      )}
      {state === 'disconnected' && (
        <p role="status" className={styles.offline}>
          <ShapeGlyph shape="hollow-square" token="--ef-text-3" />
          <span>{t('common:status.disconnected')}{tag}</span>
        </p>
      )}
      {(state === 'ok' || state === 'error' || state === 'disconnected') && (
        <div data-stale={state !== 'ok' || undefined}>{children}</div>
      )}
    </div>
  );
}
