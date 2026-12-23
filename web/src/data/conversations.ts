import { get } from '../bridge/agentd';
import type { ConversationsResponse } from '../bridge/agentd-routes.generated';
import { topicTitle } from '../domain';

/** `GET /conversations` of every character: the task forms, the trace page's titles and the overview's day read it. */
export const readConversations = () =>
  get<ConversationsResponse>('/conversations').then((r) => ({ ...r, conversations: r.conversations.map((c) => ({ ...c, title: topicTitle(c.title) })) }));
