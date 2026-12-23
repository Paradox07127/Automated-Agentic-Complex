// 最近消息: what the app announced (a task done, a reminder due), for 信箱 and the menu bar popover.
import { useEffect, useState } from 'react';
import { getBridge } from '../bridge';
import { get, post } from '../bridge/agentd';
import { UPDATE_MESSAGE } from '../../../protocol/ui-bridge/shell.mts';
import type { DesktopInboxReadResponse, DesktopInboxResponse } from '../bridge/agentd-routes.generated';
import type { NavTarget } from '../shell/nav';

export type RecentMessage = DesktopInboxResponse['recent'][number];

/** The messages newest first as agentd keeps them: read once, then each feed `inbox`; null until read. */
export function useMessages(): { messages: readonly RecentMessage[] | null; failed: boolean } {
  const [state, setState] = useState<ReturnType<typeof useMessages>>({ messages: null, failed: false });
  useEffect(() => {
    let alive = true;
    const take = (inbox: DesktopInboxResponse) => alive && setState({ messages: inbox.recent, failed: false });
    const read = () => void get<DesktopInboxResponse>('/desktop/inbox').then(take, () => alive && setState((s) => ({ ...s, failed: true })));
    read();
    const stop = getBridge().feed.subscribe((e) => {
      if (e.event === 'inbox') take(JSON.parse(e.data) as DesktopInboxResponse);
    }, read);
    return () => {
      alive = false;
      stop();
    };
  }, []);
  return state;
}

/** Marks one message read, or all; gives where the one leads. */
export const readMessages = (which: { id: string } | { all: true }): Promise<NavTarget | null> =>
  post<DesktopInboxReadResponse>('/desktop/inbox/read', which).then((r) =>
    'id' in which && which.id === UPDATE_MESSAGE ? { page: 'settings', group: 'about', item: 'update' } : r.session_id === null ? null : { page: 'tasks', sel: r.session_id });
