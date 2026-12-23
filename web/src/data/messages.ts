// 最近消息: what the app announced (a task done, a reminder due), for 信箱 and the menu bar popover.
import { useEffect, useRef, useState } from 'react';
import { getBridge } from '../bridge';
import { get, post } from '../bridge/agentd';
import { UPDATE_MESSAGE } from '../../../protocol/ui-bridge/shell.mts';
import type { DesktopInboxReadResponse, DesktopInboxResponse } from '../bridge/agentd-routes.generated';
import type { NavTarget } from '../shell/nav';
import type { RegionSource } from '../ui/useRegion';

/** The messages newest first as agentd keeps them: read once, then each feed `inbox`. The desktop panels, which have no query client, use it too. */
export function useMessages(): RegionSource<DesktopInboxResponse['recent']> {
  const [state, setState] = useState<Pick<RegionSource<DesktopInboxResponse['recent']>, 'status' | 'data' | 'error' | 'dataUpdatedAt'>>({ status: 'pending', data: undefined });
  const read = useRef(() => {});
  useEffect(() => {
    let alive = true;
    const take = (inbox: DesktopInboxResponse) => alive && setState({ status: 'success', data: inbox.recent, dataUpdatedAt: Date.now() });
    read.current = () => void get<DesktopInboxResponse>('/desktop/inbox').then(take, (error: unknown) => alive && setState((s) => ({ ...s, status: 'error', error })));
    read.current();
    const stop = getBridge().feed.subscribe((e) => {
      if (e.event === 'inbox') take(JSON.parse(e.data) as DesktopInboxResponse);
    }, read.current);
    return () => {
      alive = false;
      stop();
    };
  }, []);
  return { ...state, refetch: () => read.current() };
}

/** Marks one message read, or all; gives where the one leads. */
export const readMessages = (which: { id: string } | { all: true }): Promise<NavTarget | null> =>
  post<DesktopInboxReadResponse>('/desktop/inbox/read', which).then((r) =>
    'id' in which && which.id === UPDATE_MESSAGE ? { page: 'settings', group: 'about', item: 'update' } : r.session_id === null ? null : { page: 'tasks', sel: r.session_id });
