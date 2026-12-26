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

/** Marks one message read, or all; gives where the one leads. */
export const readMessages = (which: { id: string } | { all: true }): Promise<NavTarget | null> =>
  post<DesktopInboxReadResponse>('/desktop/inbox/read', which).then((r) =>
    'id' in which && which.id === UPDATE_MESSAGE ? { page: 'settings', group: 'about', item: 'update' } : r.session_id === null ? null : { page: 'tasks', sel: r.session_id });
