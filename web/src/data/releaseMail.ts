// The app's GitHub releases as mails, the website's notices, and which of both the user has read.
import { useCallback, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import { get, post } from '../bridge/agentd';
import type { ReleaseMailResponse, ReleaseMailSyncResponse } from '../bridge/agentd-routes.generated';
import { noticesWith } from '../features/codex/notices';
import type { CodexNotice } from '../features/codex/types';
import { useSavedSettings } from './settings';

/** The one cache entry for `GET /release-mail`. */
const RELEASE_MAIL_KEY = ['release-mail'] as const;

/** One release; `body` is text from the network, shown without HTML. */
export type ReleaseMailItem = ReleaseMailResponse['releases'][number] & {
  /** Its id in `read` and `markRead`. */
  id: string;
  /** It is the running build. */
  current: boolean;
  /** Its version is higher than the running build's. */
  newer: boolean;
};

/** The numbers of `<x.y.z>` or `<x.y.z>-<date>.<count>`; null for any other version. */
const numbers = (version: string) => /^(\d+)\.(\d+)\.(\d+)(?:-(\d+)\.(\d+))?$/.exec(version)?.slice(1).filter(Boolean).map(Number) ?? null;

/** Above 0 when `version` is newer than the running one, below 0 when older; an `<x.y.z>` alone covers all its builds. 0 when either is unreadable. */
function compare(version: string, running: string): number {
  const a = numbers(version);
  const b = numbers(running);
  if (!a || !b) return 0;
  const at = a.findIndex((n, i) => n !== b[i]);
  return at < 0 ? 0 : a[at]! - (b[at] ?? 0);
}

/** The running build's version: null for a run without a build, undefined while it is read. */
function useRunning(): string | null | undefined {
  const { data: app, isPending } = useQuery({ queryKey: ['diag', 'app'], queryFn: () => getBridge().app.info(), staleTime: Number.POSITIVE_INFINITY });
  if (isPending) return undefined;
  return app?.build ? `${app.version}-${app.build}` : null;
}

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];

const useSaved = () => useQuery({ queryKey: RELEASE_MAIL_KEY, queryFn: () => get<ReleaseMailResponse>('/release-mail') });

/** Asks the website of `source` (agentd at most as often as it allows unless `force`); rejects when agentd does not answer. */
function useSync(source: 'releases' | 'notices') {
  const qc = useQueryClient();
  return useCallback(async (force = false) => {
    const { ok, offline, ...next } = await post<ReleaseMailSyncResponse>('/release-mail/sync', { source, force });
    // A read still on its way would put back the older list.
    void qc.cancelQueries({ queryKey: RELEASE_MAIL_KEY });
    // The reply may be from before a markRead or the other source's sync still on its way.
    qc.setQueryData<ReleaseMailResponse>(RELEASE_MAIL_KEY, (old) => ({
      ...next, ...old, [source]: next[source], checked_at: next.checked_at, read: union(old?.read ?? [], next.read),
    }));
    return { ok, offline };
  }, [qc, source]);
}

/** The mails this user should see, newest first: prereleases only on the beta channel, and the running build always. Nothing
 *  here polls; `sync` asks GitHub (agentd at most once an hour unless `force`) and rejects when agentd does not answer. */
export function useReleaseMail() {
  const qc = useQueryClient();
  const { data: mail, status: mailStatus } = useSaved();
  const running = useRunning();
  const saved = useSavedSettings();
  const beta = saved.data?.updateChannel === 'beta';
  // Which mails are this user's is known only with the running build and the channel.
  const status = running === undefined || saved.isPending ? 'pending' : mailStatus;

  const mails = useMemo(
    () => (status === 'pending' ? [] : (mail?.releases ?? [])).map((r): ReleaseMailItem => ({
      ...r, id: `release:${r.tag}`, current: r.version === running, newer: !!running && compare(r.version, running) > 0,
    })).filter((m) => !m.prerelease || beta || m.current),
    [status, mail?.releases, running, beta],
  );
  const read: ReadonlySet<string> = useMemo(() => new Set(mail?.read), [mail?.read]);

  const sync = useSync('releases');

  /** Counts `ids` as read at once; a failed post reads the saved ones again, then calls `failed` with its error. */
  const markRead = useCallback(async (ids: string[], failed?: (e: unknown) => void) => {
    const loaded = qc.getQueryData(RELEASE_MAIL_KEY) !== undefined;
    // A read this one cut off: it may be what puts another post's failure right.
    let cut = false;
    const count = () => {
      cut ||= qc.isFetching({ queryKey: RELEASE_MAIL_KEY }) > 0;
      void qc.cancelQueries({ queryKey: RELEASE_MAIL_KEY });
      qc.setQueryData<ReleaseMailResponse>(RELEASE_MAIL_KEY, (old) => old && { ...old, read: union(old.read, ids) });
    };
    if (loaded) count();
    const error = await post('/release-mail/read', { ids }).then(() => null, (e: unknown) => e);
    if (loaded && error === null) {
      // A read since then may have brought the list from before the post.
      count();
      if (cut) void qc.invalidateQueries({ queryKey: RELEASE_MAIL_KEY });
      return;
    }
    // An invalidation alone would join a first read still out, from before the post.
    await qc.cancelQueries({ queryKey: RELEASE_MAIL_KEY });
    await qc.invalidateQueries({ queryKey: RELEASE_MAIL_KEY });
    if (error !== null) failed?.(error);
  }, [qc]);

  return { status, mails, read, unread: mails.filter((m) => !read.has(m.id)).length, checkedAt: mail?.checked_at ?? null, sync, markRead };
}

/** The notices for this build's version, none until it is read: the built-in and the website's saved ones. `sync` asks the website
 *  (agentd at most every 6 hours) and rejects when agentd does not answer. */
export function useCodex() {
  const running = useRunning();
  const { status, data } = useSaved();
  const notices = useMemo(
    () => (running === undefined ? [] : noticesWith(data?.notices)).filter((n) => !running || (compare(n.min_version ?? running, running) <= 0 && compare(n.max_version ?? running, running) >= 0)),
    [data?.notices, running],
  );
  return { status: running === undefined ? 'pending' : status, notices, sync: useSync('notices') };
}

/** A notice's id among the mails and notices the user has read. */
export const noticeMail = (n: Pick<CodexNotice, 'id'>): string => `notice:${n.id}`;

/** The notices the user has not read; empty until both reads are in. */
export function useUnreadNotices(): readonly CodexNotice[] {
  const { status, notices } = useCodex();
  const mail = useReleaseMail();
  const known = mail.status === 'success' && status !== 'pending';
  return useMemo(() => (known ? notices.filter((n) => !mail.read.has(noticeMail(n))) : []), [known, notices, mail.read]);
}
