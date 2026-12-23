import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import { Empty } from './Empty';
import { ErrBar } from './ErrBar';
import { StillReading, useBannerAt, useInSheet } from './PageIssues';
import { SkelShapes } from './Skel';
import { Spinner } from './Spinner';
import { useRegion, type RegionOptions, type RegionSource } from './useRegion';
import styles from './Region.module.css';

export interface RegionProps<T> extends RegionOptions<T> {
  q: RegionSource<T>;
  what: string;
  reserve?: { rows: number } | { height: number };
  skel?: 'cards';
  empty?: { text: string; action?: ReactNode };
  children: (data: T) => ReactNode;
}

const ROW_PX = 22;
const HEAD_PX = 26;

const reservedPx = (r: RegionProps<unknown>['reserve']) => (r == null ? undefined : 'height' in r ? r.height : HEAD_PX + r.rows * ROW_PX);

export function Region<T>({ q, what, reserve, skel, empty, children, ...opts }: RegionProps<T>) {
  const { t } = useTranslation(['ui', 'common']);
  const v = useRegion(q, what, opts);
  const { told, retry } = v;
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

  // The page says why at its top: a section with nothing to show keeps its skeleton.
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
          {v.state === 'slow' && !told && (
            <p role="status" className={styles.head}>
              <StillReading what={what} since={v.since} />
            </p>
          )}
          <SkelShapes shape={shape} rows={n} />
        </>,
        !told || v.state === 'slow',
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

/** Tells the page's top of a read for a part of the page that draws the data without a Region; in a sheet a failure stands here. */
export function ReadIssue({ q, what, ...opts }: { q: RegionSource<unknown>; what: string } & Omit<RegionOptions<unknown>, 'isEmpty'>) {
  const { t } = useTranslation('ui');
  const v = useRegion(q, what, opts);
  const here = useInSheet() && (v.state === 'failed' || v.state === 'stale');
  return here && <ErrBar message={t('pageIssues.readFailed', { what, reason: v.reason })} onRetry={v.retry} />;
}
