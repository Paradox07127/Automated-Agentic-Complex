import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import { bridgeFailure, canReadAgain } from '../domain/errorText';
import { Empty } from './Empty';
import { useBannerAt, usePageIssue, usePageIssues } from './PageIssues';
import { SkelShapes } from './Skel';
import { Spinner } from './Spinner';
import { reasonOf, useRegion, type RegionSource } from './useRegion';
import styles from './Region.module.css';

export interface RegionProps<T> {
  q: RegionSource<T>;
  what: string;
  reserve?: { rows: number } | { height: number };
  skel?: 'cards';
  isEmpty?: (data: T) => boolean;
  empty?: { text: string; action?: ReactNode };
  onRetry?: () => void;
  children: (data: T) => ReactNode;
}

const ROW_PX = 22;
const HEAD_PX = 26;

const reservedPx = (r: RegionProps<unknown>['reserve']) => (r == null ? undefined : 'height' in r ? r.height : HEAD_PX + r.rows * ROW_PX);

export function Region<T>({ q, what, reserve, skel, isEmpty, empty, onRetry, children }: RegionProps<T>) {
  const { t } = useTranslation(['ui', 'common']);
  const v = useRegion(q, isEmpty);
  const retry = v.retry && (onRetry ?? v.retry);
  const atPage = usePageIssue(v.state === 'stale' || v.state === 'failed' || v.state === 'offline' ? { what, reason: v.reason, at: v.at, retry } : null);
  const bannerAt = useBannerAt(v.state === 'offline' ? null : v.reason);
  const minHeight = reservedPx(reserve);
  const again = retry && (
    <>
      {' │ '}
      <button type="button" className={styles.link} onClick={retry}>
        {t('common:actions.retry')}
      </button>
    </>
  );
  const box = (extra: ReactNode, busy = false) => (
    <div className={styles.region} data-stub="Region" data-state={v.state} aria-busy={busy || undefined} style={{ minHeight }}>
      {extra}
    </div>
  );

  // The page says why at its top: a section with nothing to show keeps its skeleton, still.
  const told = v.state === 'offline' || atPage;
  switch (v.data === undefined && told ? 'loading' : v.state) {
    case 'wait':
      return box(null, true);
    case 'loading':
    case 'slow': {
      const rows = reserve && 'rows' in reserve ? reserve.rows : 0;
      const px = minHeight ?? 0;
      const shape = skel ?? (rows > 0 ? 'rows' : 'block');
      // Rows and cards fill the reserved height when only a height is given.
      const n = rows || (shape === 'cards' ? 2 : Math.max(2, Math.floor((px - 16) / ROW_PX)));
      return box(
        <>
          {v.state === 'slow' && (
            <p role="status" className={styles.head}>
              <Trans t={t} i18nKey="region.slow" values={{ seconds: v.waited }} components={{ num: <span className={styles.num} /> }} />
            </p>
          )}
          <SkelShapes shape={shape} rows={n} />
        </>,
        !told,
      );
    }
    case 'failed':
      // Outside a page's bar (a sheet, a desktop panel):「没有读到X：原因 · [重试]」in place.
      return box(
        <p role="alert" className={styles.fail}>
          <span className={styles.sq} aria-hidden="true" />
          <span>
            {t('region.failed', { what, reason: v.reason })}
            {again}
          </span>
        </p>,
      );
    case 'empty':
      return (
        <div className={styles.region} data-stub="Region" data-state="empty">
          <Empty inline icon="grid" title={empty?.text ?? t('region.empty', { what })} action={empty?.action} />
        </div>
      );
    default: {
      const data = v.data as T;
      // The page banner already gives the time of the data below it; a section repeats it only when its own differs.
      const sameAsBanner = told && v.at != null && bannerAt != null && formatClock(v.at) === formatClock(bannerAt);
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
              {!told && (
                <span className={styles.why}>
                  {t('readFailed', { reason: v.reason })}
                  {again}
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

/** Tells the page of a read for a part of it that draws the data without a Region: that it failed, and how old its data is while agentd is away.
 *  `shell`: the shell answers it, with agentd or without. */
export function ReadIssue({ q, what, shell }: { q: RegionSource<unknown>; what: string; shell?: boolean }) {
  const { refetch } = q;
  // A read whose plug-in is off has nothing to list.
  const failed = q.status === 'error' && bridgeFailure(q.error).code !== 'plugin_off';
  const offline = usePageIssues()?.offline;
  usePageIssue(failed || (offline && !shell) ? { what, reason: reasonOf(q.error), at: q.dataUpdatedAt || undefined, retry: refetch && canReadAgain(q.error) ? () => void refetch() : undefined } : null);
  return null;
}
