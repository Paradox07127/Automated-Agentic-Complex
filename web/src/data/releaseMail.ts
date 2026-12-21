// The app's GitHub releases as mails, and which mails and notices the user has read.
import { useCallback, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import { get, post } from '../bridge/agentd';
import type { ReleaseMailResponse, ReleaseMailSyncResponse } from '../bridge/agentd-routes.generated';
import { useSavedSettings } from '../shell/hotkeys';

/** The one cache entry for `GET /release-mail`. */
export const RELEASE_MAIL_KEY = ['release-mail'] as const;

/** One release; `body` is text from the network, shown without HTML. */
export type ReleaseMailItem = ReleaseMailResponse['releases'][number] & {
  /** Its id in `read` and `markRead`. */
  id: string;
  /** It is the running build. */
  current: boolean;
  /** Its version is higher than the running build's. */
  newer: boolean;
};

/** The numbers of `<x.y.z>-<date>.<count>`; null for any other version. */
const numbers = (version: string) => /^(\d+)\.(\d+)\.(\d+)-(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number) ?? null;

function isNewer(version: string, running: string): boolean {
  const a = numbers(version);
  const b = numbers(running);
  if (!a || !b) return false;
  const at = a.findIndex((n, i) => n !== b[i]);
  return at >= 0 && a[at]! > b[at]!;
}

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];

/** The mails this user should see, newest first: prereleases only on the beta channel, and the running build always. Nothing
 *  here polls; `sync` asks GitHub (agentd at most once an hour unless `force`) and rejects when agentd does not answer. */
export function useReleaseMail() {
  const qc = useQueryClient();
  const mail = useQuery({ queryKey: RELEASE_MAIL_KEY, queryFn: () => get<ReleaseMailResponse>('/release-mail') }).data;
  const app = useQuery({ queryKey: ['diag', 'app'], queryFn: () => getBridge().app.info(), staleTime: Number.POSITIVE_INFINITY }).data;
  const beta = useSavedSettings().updateChannel === 'beta';
  const running = app?.build ? `${app.version}-${app.build}` : null;

  const mails = useMemo(
    () => (mail?.releases ?? []).map((r): ReleaseMailItem => ({
      ...r, id: `release:${r.tag}`, current: r.version === running, newer: running !== null && isNewer(r.version, running),
    })).filter((m) => !m.prerelease || beta || m.current),
    [mail?.releases, running, beta],
  );
  const read: ReadonlySet<string> = useMemo(() => new Set(mail?.read), [mail?.read]);

  const sync = useCallback(async (force: boolean) => {
    const { ok, offline, ...next } = await post<ReleaseMailSyncResponse>('/release-mail/sync', { force });
    // A read still on its way would put back the older list.
    void qc.cancelQueries({ queryKey: RELEASE_MAIL_KEY });
    // The reply may be from before a markRead still on its way.
    qc.setQueryData<ReleaseMailResponse>(RELEASE_MAIL_KEY, (old) => ({ ...next, read: union(old?.read ?? [], next.read) }));
    return { ok, offline };
  }, [qc]);

  /** Counts `ids` as read at once; a failed post reads the saved ones again. */
  const markRead = useCallback(async (ids: string[]) => {
    const loaded = qc.getQueryData(RELEASE_MAIL_KEY) !== undefined;
    if (loaded) {
      void qc.cancelQueries({ queryKey: RELEASE_MAIL_KEY });
      qc.setQueryData<ReleaseMailResponse>(RELEASE_MAIL_KEY, (old) => old && { ...old, read: union(old.read, ids) });
    }
    const saved = await post('/release-mail/read', { ids }).then(() => true, () => false);
    if (loaded && saved) return;
    // An invalidation alone would join a first read still out, from before the post.
    await qc.cancelQueries({ queryKey: RELEASE_MAIL_KEY });
    await qc.invalidateQueries({ queryKey: RELEASE_MAIL_KEY });
  }, [qc]);

  return { mails, read, unread: mails.filter((m) => !read.has(m.id)).length, checkedAt: mail?.checked_at ?? null, sync, markRead };
}
