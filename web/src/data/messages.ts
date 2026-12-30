// 最近消息: what the app announced (a task done, a reminder due), for 信箱 and the menu bar popover.
import { useEffect, useState } from 'react';
import { getBridge } from '../bridge';
import { get, post } from '../bridge/agentd';
import { inboxFeed } from '../../../protocol/ui-bridge/desktop.mts';
import { UPDATE_MESSAGE } from '../../../protocol/ui-bridge/shell.mts';
import type { DesktopInboxReadResponse, DesktopInboxResponse } from '../bridge/agentd-routes.generated';
import type { NavTarget } from '../shell/nav';
import type { RegionSource } from '../ui/useRegion';

export function useMessages(): RegionSource<DesktopInboxResponse['recent']> {
  const [state, setState] = useState<RegionSource<DesktopInboxResponse['recent']>>({ status: 'pending', data: undefined });
  const [inbox] = useState(() => inboxFeed(
    () => get<DesktopInboxResponse>('/desktop/inbox'),
    ({ recent }) => setState({ status: 'success', data: recent, dataUpdatedAt: Date.now() }),
    (error) => setState((s) => ({ ...s, status: 'error', error })),
  ));
  useEffect(() => {
    const stop = getBridge().feed.subscribe(inbox.receive, inbox.read);
    void inbox.read();
    return () => {
      inbox.cancel();
      stop();
    };
  }, [inbox]);
  return { ...state, refetch: inbox.read };
}

/** Where a message leads: the new version's row, the mailbox for a letter of hers, the task it tells of, or nowhere. */
export const messageTarget = (id: string, session: string | null): NavTarget | null =>
  id === UPDATE_MESSAGE ? { page: 'settings', group: 'about', item: 'update' } : id.startsWith('letter-') ? { page: 'inbox', sel: id } : session === null ? null : { page: 'tasks', sel: session };

/** Marks one message read, or all; gives where the one leads. */
export const readMessages = (which: { id: string } | { all: true }): Promise<NavTarget | null> =>
  post<DesktopInboxReadResponse>('/desktop/inbox/read', which).then((r) => ('id' in which ? messageTarget(which.id, r.session_id) : null));
