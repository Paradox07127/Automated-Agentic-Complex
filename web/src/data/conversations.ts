import { get } from '../bridge/agentd';
import type { ConversationsResponse } from '../bridge/agentd-routes.generated';

/** `GET /conversations` of every character: the task forms, the trace page's titles and the overview's day read it. */
export const readConversations = () => get<ConversationsResponse>('/conversations');
