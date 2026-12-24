import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Banner } from './Banner';
import { ErrBar } from './ErrBar';

/** A read the page speaks of: one that failed has a `reason`, one that takes long a `since`; with neither the page's top says it already: agentd is away, or config.json cannot be read. */
interface PageIssue {
  what: string;
  reason?: string | undefined;
  /** When the read began (epoch ms). */
  since?: number | undefined;
  /** 下面旧数据的时间（epoch ms） */
  at?: number | undefined;
  retry?: (() => unknown) | undefined;
  /** The shell answers it, with agentd or without. */
  shell?: boolean | undefined;
}

interface Ctx {
  offline: boolean;
  /** Null in a sheet, which covers the page's top: what is read there is told there. */
  report: ((id: string, issue: PageIssue | null) => void) | null;
}

const IssuesCtx = createContext<Ctx | null>(null);
/** The data time each page banner shows: per failure reason, and the page's own offline banner under `null`. */
const BannerAtCtx = createContext<ReadonlyMap<string | null, number>>(new Map());

export interface PageIssuesProps {
  /** Where the bars go; default: in place, above the children. `away`: agentd is away and the page reads from it, with the time of its oldest data. */
  into?: (bars: ReactNode, away: { at: number | undefined } | null) => ReactNode;
  offline?: boolean;
  children: ReactNode;
}

const oldest = (list: readonly PageIssue[]) => list.reduce<number | undefined>((min, { at }) => (at != null && !(min! <= at) ? at : min), undefined);

export function PageIssues({ into = (bars) => bars, offline = false, children }: PageIssuesProps) {
  const { t } = useTranslation('ui');
  const [issues, setIssues] = useState<ReadonlyMap<string, PageIssue>>(new Map());
  const report = useCallback((id: string, issue: PageIssue | null) => {
    setIssues((prev) => {
      if (!issue && !prev.has(id)) return prev;
      const next = new Map(prev);
      if (issue) next.set(id, issue);
      else next.delete(id);
      return next;
    });
  }, []);
  const ctx = useMemo(() => ({ offline, report }), [offline, report]);
  const names = (list: readonly PageIssue[]) => [...new Set(list.map((i) => i.what))].join(t('pageIssues.listSeparator'));
  const { bars, slow, away, bannerAt } = useMemo(() => {
    const all = [...issues.values()];
    const told = offline ? all.filter((i) => i.shell) : all;
    const unlinked = offline ? all.filter((i) => !i.shell) : [];
    const bars = new Map<string, PageIssue[]>();
    for (const i of told) if (i.reason != null) bars.set(i.reason, [...(bars.get(i.reason) ?? []), i]);
    const away = unlinked.length > 0 ? { at: oldest(unlinked) } : null;
    const bannerAt = new Map<string | null, number>();
    for (const [reason, at] of [[null, away?.at] as const, ...[...bars].map(([reason, list]) => [reason, oldest(list)] as const)]) if (at != null) bannerAt.set(reason, at);
    return { bars, slow: told.filter((i) => i.since != null), away, bannerAt };
  }, [issues, offline]);
  return (
    <IssuesCtx.Provider value={ctx}>
      <BannerAtCtx.Provider value={bannerAt}>
        {into(
          (bars.size > 0 || slow.length > 0) && (
            <>
              {[...bars].map(([reason, list]) => (
                <ErrBar
                  key={reason}
                  message={t('pageIssues.readFailed', { what: names(list), reason })}
                  staleAt={bannerAt.get(reason)}
                  onRetry={list.some((i) => i.retry) ? () => Promise.all(list.map((i) => i.retry?.())) : undefined}
                />
              ))}
              {slow.length > 0 && <Banner severity="info" icon="clock" title={<StillReading what={names(slow)} since={Math.min(...slow.map((i) => i.since!))} />} />}
            </>
          ),
          away,
        )}
        {children}
      </BannerAtCtx.Provider>
    </IssuesCtx.Provider>
  );
}

/** 仍在读取X │ 已等待 N 秒, counted each second. */
export function StillReading({ what, since }: { what: string; since: number }) {
  const { t } = useTranslation('ui');
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <Trans t={t} i18nKey="region.slow" values={{ what, seconds: Math.max(0, Math.round((now - since) / 1000)) }} components={{ num: <span className="num" /> }} />;
}

/** While `on`, what `children` read is told where they show it. */
export function IssuesInPlace({ on, children }: { on: boolean; children: ReactNode }) {
  const page = useContext(IssuesCtx);
  const ctx = useMemo(() => (on && page ? { ...page, report: null } : page), [on, page]);
  return <IssuesCtx.Provider value={ctx}>{children}</IssuesCtx.Provider>;
}

/** The data time the page banner shows for a failure with `reason`, or for the offline banner with null. */
export const useBannerAt = (reason: string | null) => useContext(BannerAtCtx).get(reason);

export const useInSheet = () => useContext(IssuesCtx)?.report === null;

export const usePageOffline = () => useContext(IssuesCtx)?.offline ?? false;

/** Hands `issue` to the page top while it is set; true when a PageIssues shows it there. */
export function usePageIssue(issue: PageIssue | null): boolean {
  const report = useContext(IssuesCtx)?.report;
  const id = useId();
  const retry = useRef(issue?.retry);
  retry.current = issue?.retry;
  const { what, reason, since, at, shell } = issue ?? {};
  const canRetry = issue?.retry != null;
  useEffect(() => {
    report?.(id, what == null ? null : { what, reason, since, at, shell, retry: canRetry ? () => retry.current?.() : undefined });
  }, [report, id, what, reason, since, at, shell, canRetry]);
  useEffect(() => () => report?.(id, null), [report, id]);
  return report != null && issue != null;
}
