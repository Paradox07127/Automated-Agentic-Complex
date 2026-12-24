// agentd wire shapes for conversations, history and memory (see index.ts).
import type {
  AttentionSummaryResponse, BlacklistResponse, ConversationsResponse, ConversationsTurnsResponse,
  EpisodesResponse, MemoryResponse,
} from '../../bridge/agentd-routes.generated';

export type WireConversation = ConversationsResponse['conversations'][number];

/** A guide action of a stored reply; the final `line` event (daemon/turns.py) carries the same. */
export type WireGuideAction = NonNullable<ConversationsTurnsResponse['turns'][number]['guide_actions']>[number];

export type WireTurn = ConversationsTurnsResponse['turns'][number];

export type WireFact = MemoryResponse['facts'][number];

export type WireEpisode = EpisodesResponse['episodes'][number];

/** GET /episodes?date= reply, without the top-level `threads` no page reads. */
export type WireEpisodeDay = Omit<EpisodesResponse, 'threads'>;

/** What the user can exclude by; `title_patterns` and `mode` only hold what an earlier version kept. */
export type BlacklistField = Exclude<keyof BlacklistResponse, 'title_patterns' | 'mode'>;

export type WireBlacklist = BlacklistResponse;

export type WireAttention = AttentionSummaryResponse;

