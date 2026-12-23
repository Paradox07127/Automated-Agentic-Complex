import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { get } from '../bridge/agentd';
import type { ConversationsResponse } from '../bridge/agentd-routes.generated';
import { topicTitle, type WireConversation } from '../domain';

/** Every cached read of `GET /conversations`; one character's own list (对话) has her id after it, the desktop's list 'desk'. */
export const CONVERSATIONS_KEY = ['conversations'] as const;

/** `GET /conversations` of the character on the desktop. */
export const readConversations = () =>
  get<ConversationsResponse>('/conversations').then((r) => ({ ...r, conversations: r.conversations.map((c) => ({ ...c, title: topicTitle(c.title) })) }));

/** The topics of the character on the desktop: the trace page's titles and ⌘K read them. */
export const useDeskConversations = <T = WireConversation[]>(opts: Pick<UseQueryOptions<WireConversation[], Error, T>, 'enabled' | 'staleTime' | 'select'>) =>
  useQuery({ ...opts, queryKey: [...CONVERSATIONS_KEY, 'desk'], queryFn: () => readConversations().then((r) => r.conversations) });
