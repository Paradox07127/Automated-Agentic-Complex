// The app's GitHub releases as mails, and which mails and notices the user has read.
import { useCallback, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import { get, post } from '../bridge/agentd';
import type { CodexUpdatesResponse, ReleaseMailResponse, ReleaseMailSyncResponse } from '../bridge/agentd-routes.generated';
import { mergeCodex } from '../features/codex/data';
import type { CodexNotice, CodexRemoteBundle } from '../features/codex/types';
import { useSavedSettingsRead } from '../shell/hotkeys';

/** The one cache entry for `GET /release-mail`. */
export const RELEASE_MAIL_KEY = ['release-mail'] as const;
/** The one cache entry for `GET /codex/updates`. */
export const CODEX_UPDATES_KEY = ['codex', 'updates'] as const;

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
  const { data: mail, status: mailStatus } = useQuery({ queryKey: RELEASE_MAIL_KEY, queryFn: () => get<ReleaseMailResponse>('/release-mail') });
  const { data: app, isPending: appPending } = useQuery({ queryKey: ['diag', 'app'], queryFn: () => getBridge().app.info(), staleTime: Number.POSITIVE_INFINITY });
  const saved = useSavedSettingsRead();
  const beta = saved.data?.updateChannel === 'beta';
  // Which mails are this user's is known only with the running build and the channel.
  const status = appPending || saved.isPending ? 'pending' : mailStatus;
  const running = app?.build ? `${app.version}-${app.build}` : null;

  const mails = useMemo(
    () => (status === 'pending' ? [] : (mail?.releases ?? [])).map((r): ReleaseMailItem => ({
      ...r, id: `release:${r.tag}`, current: r.version === running, newer: running !== null && isNewer(r.version, running),
    })).filter((m) => !m.prerelease || beta || m.current),
    [status, mail?.releases, running, beta],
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

  return { status, mails, read, unread: mails.filter((m) => !read.has(m.id)).length, checkedAt: mail?.checked_at ?? null, sync, markRead };
}

/** The texts and notices built in, with the saved online ones; `sync` asks the website (agentd at most every 6 hours) and rejects when agentd does not answer. */
export function useCodex() {
  const qc = useQueryClient();
  const { status, data } = useQuery({ queryKey: CODEX_UPDATES_KEY, queryFn: () => get<CodexUpdatesResponse>('/codex/updates') });
  const bundle = data?.bundle as CodexRemoteBundle | null | undefined;
  const codex = useMemo(() => mergeCodex(bundle), [bundle]);
  const sync = useCallback(async () => {
    const { updated } = await post<{ updated?: boolean }>('/codex/sync', { force: false });
    if (updated) await qc.invalidateQueries({ queryKey: CODEX_UPDATES_KEY });
  }, [qc]);
  return { status, codex, sync };
}

/** The notices the user has not read; empty until both reads are in. */
export function useUnreadNotices(): readonly CodexNotice[] {
  const { status, codex } = useCodex();
  const mail = useReleaseMail();
  const known = mail.status === 'success' && status !== 'pending';
  return useMemo(() => (known ? codex.notices.filter((n) => !mail.read.has(`notice:${n.id}`)) : []), [known, codex, mail.read]);
}
