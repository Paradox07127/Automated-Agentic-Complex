// agentd wire shapes for conversations, history and memory (see index.ts).
import type {
  AttentionSummaryResponse, BlacklistResponse, ConversationsResponse, ConversationsTurnsResponse, DiagObservationResponse,
  EpisodesResponse, MemoryResponse, MemoryVersionsResponse, SummaryRunsResponse,
} from '../../bridge/agentd-routes.generated';

export type WireConversation = ConversationsResponse['conversations'][number];

/** A guide action of a stored reply; the final `line` event (daemon/turns.py) carries the same. */
export type WireGuideAction = NonNullable<ConversationsTurnsResponse['turns'][number]['guide_actions']>[number];

export type WireTurn = ConversationsTurnsResponse['turns'][number];

export type WireFact = MemoryResponse['facts'][number];

/** Oldest first, the current one last. */
export type WireFactVersion = MemoryVersionsResponse['versions'][number];

export type WireEpisode = EpisodesResponse['episodes'][number];

/** GET /episodes?date= reply, without the top-level `threads` no page reads. */
export type WireEpisodeDay = Omit<EpisodesResponse, 'threads'>;

export type AllowField = keyof BlacklistResponse['allow'];
export type BlacklistField = AllowField | 'title_patterns';

/** In mode allow only `allow` entries are read. */
export type WireBlacklist = BlacklistResponse;

export type WireAttention = AttentionSummaryResponse;

/** Never carries pixels. */
export type WireObservationDetail = DiagObservationResponse;

/** Newest first, no text. */
export type WireSummaryRun = SummaryRunsResponse['runs'][number];
