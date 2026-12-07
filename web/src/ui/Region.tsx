import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { formatClock } from '../domain';
import { Icon } from './Icon';
import { useBannerAt, usePageIssue } from './PageIssues';
import { SkelShapes } from './Skel';
import { Spinner } from './Spinner';
import { useRegion, type RegionSource } from './useRegion';
import styles from './Region.module.css';

/** 区块占位：首次加载、读得慢、刷新中、空、出错有旧数据、出错没有数据、断开，同一套画法和文案。 */
export interface RegionProps<T> {
  /** react-query 结果，或者同样形状的对象 */
  q: RegionSource<T>;
  /** 错误文案里的对象名，例如「会话」 */
  what: string;
  /** 和正常态一样高：预计行数或像素高 */
  reserve?: { rows: number } | { height: number };
  /** 加载时骨架的形状，随区块内容；默认按 reserve：给行数画行，给高度画整块 */
  skel?: 'rows' | 'cards' | 'chart';
  /** 判空，默认空数组算空 */
  isEmpty?: (data: T) => boolean;
  /** 空态：一行原因，最多一个动作；默认「还没有<what>」 */
  empty?: { text: string; action?: ReactNode };
  /** 重试，默认 q.refetch */
  onRetry?: () => void;
  /** 有数据时的内容 */
  children: (data: T) => ReactNode;
}

const ROW_PX = 22;
const HEAD_PX = 26;

const reservedPx = (r: RegionProps<unknown>['reserve']) => (r == null ? undefined : 'height' in r ? r.height : HEAD_PX + r.rows * ROW_PX);

function Retry({ onRetry }: { onRetry?: (() => void) | undefined }) {
  const { t } = useTranslation();
  if (!onRetry) return null;
  return (
    <>
      {' │ '}
      <button type="button" className={styles.link} onClick={onRetry}>
        {t('actions.retry')}
      </button>
    </>
  );
}

export interface RegionFailProps {
  /** 没读到的对象 */
  what: string;
  /** 原因 */
  reason: string;
  onRetry?: (() => void) | undefined;
}

/** 就地写的失败行「没有读到X：原因 · [重试]」；区块整体没数据时用它，部分读取失败时放在失败的那一块里。 */
export function RegionFail({ what, reason, onRetry }: RegionFailProps) {
  const { t } = useTranslation('ui');
  return (
    <p role="alert" className={styles.fail} data-region-fail="">
      <span className={styles.sq} aria-hidden="true" />
      <span>
        {t('region.failed', { what, reason })}
        <Retry onRetry={onRetry} />
      </span>
    </p>
  );
}

export function Region<T>({ q, what, reserve, skel, isEmpty, empty, onRetry, children }: RegionProps<T>) {
  const { t } = useTranslation('ui');
  const v = useRegion(q, isEmpty);
  const retry = onRetry ?? (q.refetch ? () => void q.refetch?.() : undefined);
  const atPage = usePageIssue(v.state === 'stale' ? { what, reason: v.reason, at: v.at, retry } : null);
  const bannerAt = useBannerAt(v.state === 'offline' ? null : v.reason);
  const minHeight = reservedPx(reserve);
  const box = (extra: ReactNode, busy = false) => (
    <div className={styles.region} data-stub="Region" data-state={v.state} aria-busy={busy || undefined} style={{ minHeight }}>
      {extra}
    </div>
  );

  switch (v.state) {
    case 'wait':
      return box(null, true);
    case 'loading':
    case 'slow': {
      const rows = reserve && 'rows' in reserve ? reserve.rows : 0;
      const px = reservedPx(reserve) ?? 0;
      const shape = skel ?? (rows > 0 ? 'rows' : 'block');
      // Rows and cards fill the reserved height when only a height is given.
      const n = rows || (shape === 'cards' ? 2 : Math.max(2, Math.floor((px - 16) / ROW_PX)));
      return box(
        <>
          {v.state === 'slow' && (
            <p role="status" className={styles.head}>
              <Trans t={t} i18nKey="region.slow" values={{ seconds: v.waited }} components={{ num: <span className={styles.num} /> }} />
              <Retry onRetry={retry} />
            </p>
          )}
          <SkelShapes shape={shape} rows={n} />
        </>,
        true,
      );
    }
    case 'failed':
      return box(<RegionFail what={what} reason={v.reason} onRetry={retry} />);
    case 'empty':
      return (
        <div className={styles.region} data-stub="Region" data-state="empty">
          <p role="status" className={styles.empty}>
            <Icon name="grid" size={14} />
            <span>{empty?.text ?? t('region.empty', { what })}</span>
            {empty?.action}
          </p>
        </div>
      );
    default: {
      const data = v.data as T;
      // The page banner already gives the time of the data below it; a section repeats it only when its own differs.
      const sameAsBanner = (v.state === 'offline' || atPage) && v.at != null && bannerAt != null && formatClock(v.at) === formatClock(bannerAt);
      const tag = (v.state === 'stale' || v.state === 'offline') && !sameAsBanner;
      return (
        <div className={styles.region} data-stub="Region" data-state={v.state}>
          {v.state === 'refreshing' && (
            <span className={styles.spin}>
              <Spinner label={t('region.refreshing')} />
            </span>
          )}
          {tag && (
            <p className={styles.tag} role="status">
              <span>
                {v.at != null ? (
                  <Trans t={t} i18nKey="region.dataAt" values={{ time: formatClock(v.at) }} components={{ num: <span className={styles.num} /> }} />
                ) : (
                  t('region.cached')
                )}
              </span>
              {v.state === 'stale' && !atPage && (
                <span className={styles.why}>
                  {t('readFailed', { reason: v.reason })}
                  <Retry onRetry={retry} />
                </span>
              )}
            </p>
          )}
          {children(data)}
        </div>
      );
    }
  }
}
