import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { get } from '../bridge/agentd';
import type { ConversationsResponse } from '../bridge/agentd-routes.generated';
import { topicTitle, type WireConversation } from '../domain';

/** 对话 keys by character id. The desktop's implicit current character has a different response shape. */
export const CONVERSATIONS_KEY = ['conversations'] as const;
export const DESK_TOPICS = [...CONVERSATIONS_KEY, { desktop: true }] as const;

/** The local count of turns already seen per topic, kept apart by character. */
export const seenKey = (id: string) => `ef.chat.seenTurns.${id}`;

export function forgetSeenTurns() {
  for (const key of Object.keys(localStorage)) if (key.startsWith(seenKey(''))) localStorage.removeItem(key);
}

/** The topics of the character on the desktop: the trace page's titles and ⌘K read them. */
export const useDeskConversations = <T = WireConversation[]>(opts: Pick<UseQueryOptions<WireConversation[], Error, T>, 'enabled' | 'staleTime' | 'select'>) =>
  useQuery({ ...opts, queryKey: DESK_TOPICS, queryFn: async () => (await get<ConversationsResponse>('/conversations')).conversations.map((c) => ({ ...c, title: topicTitle(c.title) })) });
