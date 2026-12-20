// agentd wire shapes for conversations, history and memory (see index.ts).
import type {
  AttentionBrowserResponse, AttentionSummaryResponse, BlacklistResponse, ConversationsResponse, ConversationsTurnsResponse, DiagObservationResponse,
  EpisodesResponse, HistoryResponse, MemoryResponse, MemoryVersionsResponse, SummaryRunsResponse,
} from '../../bridge/agentd-routes.generated';

export type WireConversation = ConversationsResponse['conversations'][number];

/** A guide action on the final `line` event (daemon/turns.py); no route returns it. */
export interface WireGuideAction {
  kind: 'open_page' | 'start_tour' | 'open_codex' | 'ask_followup';
  label: string;
  target?: Record<string, unknown>;
  tour_id?: string;
  doc_id?: string;
  guide_id?: string;
  tab?: 'start' | 'showcase' | 'manual' | 'guides' | 'notice';
  prompt?: string;
}

/** A conversation turn; /history rows carry conversation_id too. */
export type WireTurn = ConversationsTurnsResponse['turns'][number] & Partial<Pick<HistoryResponse['turns'][number], 'conversation_id'>>;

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

/** `current` is null while paused, unfocused or older than 15 s. */
export type WireBrowser = AttentionBrowserResponse;

/** Never carries pixels. */
export type WireObservationDetail = DiagObservationResponse;

/** Newest first, no text. */
export type WireSummaryRun = SummaryRunsResponse['runs'][number];
