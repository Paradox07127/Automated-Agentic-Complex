import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ErrBar } from './ErrBar';

interface PageIssue {
  what: string;
  reason: string;
  /** 下面旧数据的时间（epoch ms） */
  at?: number;
  retry?: () => void;
}

interface Ctx {
  offline: boolean;
  report: (id: string, issue: PageIssue | null) => void;
}

const IssuesCtx = createContext<Ctx | null>(null);
/** The data time each page banner shows: per failure reason, and the page's own offline banner under `null`. */
const BannerAtCtx = createContext<ReadonlyMap<string | null, number>>(new Map());

export interface PageIssuesProps {
  /** Where the bars go; default: in place, above the children. */
  into?: (bars: ReactNode, at?: number) => ReactNode;
  offline?: boolean;
  /** 断开时页面自己的横幅写的数据时间（epoch ms）；默认取各处数据里最早的 */
  at?: number;
  children: ReactNode;
}

export function PageIssues({ into = (bars) => bars, offline = false, at, children }: PageIssuesProps) {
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
  const { bars, bannerAt, awayAt } = useMemo(() => {
    const groups = new Map<string, PageIssue[]>();
    for (const i of issues.values()) {
      const list = groups.get(i.reason);
      if (list) list.push(i);
      else groups.set(i.reason, [i]);
    }
    const bars = [...groups].map(([reason, list]) => {
      const ats = list.flatMap((i) => (i.at != null ? [i.at] : []));
      return { reason, list, staleAt: ats.length ? Math.min(...ats) : undefined };
    });
    const awayAt = at ?? bars.reduce<number | undefined>((min, b) => (b.staleAt != null && !(min! <= b.staleAt) ? b.staleAt : min), undefined);
    const bannerAt = new Map<string | null, number>();
    if (offline && awayAt != null) bannerAt.set(null, awayAt);
    if (!offline) for (const b of bars) if (b.staleAt != null) bannerAt.set(b.reason, b.staleAt);
    return { bars, bannerAt, awayAt };
  }, [issues, offline, at]);
  return (
    <IssuesCtx.Provider value={ctx}>
      <BannerAtCtx.Provider value={bannerAt}>
        {into(
          !offline &&
          bars.length > 0 &&
          bars.map(({ reason, list, staleAt }) => {
            const whats = [...new Set(list.map((i) => i.what))].join(t('pageIssues.listSeparator'));
            const retries = list.flatMap((i) => (i.retry ? [i.retry] : []));
            return <ErrBar key={reason} message={t('pageIssues.readFailed', { what: whats, reason })} staleAt={staleAt} onRetry={retries.length ? () => retries.forEach((r) => r()) : undefined} />;
          }),
          awayAt,
        )}
        {children}
      </BannerAtCtx.Provider>
    </IssuesCtx.Provider>
  );
}

/** The data time the page banner shows for a failure with `reason`, or for the offline banner with null. */
export const useBannerAt = (reason: string | null) => useContext(BannerAtCtx).get(reason);

export const usePageIssues = () => useContext(IssuesCtx);

/** Hands `issue` to the page top while it is set; true when a PageIssues shows it there. */
export function usePageIssue(issue: PageIssue | null): boolean {
  const ctx = useContext(IssuesCtx);
  const id = useId();
  const retry = useRef(issue?.retry);
  retry.current = issue?.retry;
  const what = issue?.what;
  const reason = issue?.reason;
  const at = issue?.at;
  const canRetry = issue?.retry != null;
  useEffect(() => {
    if (!ctx) return;
    ctx.report(id, what != null && reason != null ? { what, reason, at, retry: canRetry ? () => retry.current?.() : undefined } : null);
  }, [ctx, id, what, reason, at, canRetry]);
  useEffect(() => () => ctx?.report(id, null), [ctx, id]);
  return ctx != null && !ctx.offline && issue != null;
}
