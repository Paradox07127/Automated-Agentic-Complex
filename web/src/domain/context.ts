// Memory, observation and conversation entities. All times are epoch milliseconds.
import type { MemoryResponse } from '../bridge/agentd-routes.generated';
import type { WireGuideAction, WireTurn } from './wire/context';
import type { FactKind, MemorySource, TurnResult } from './states';

/** `GET /memory` fact. */
export interface Fact {
  /** fact_id. */
  id: string;
  /** Send back as expected_version. */
  version: number;
  /** The character it is private to; null: shared by all. */
  owner: string | null;
  kind: FactKind;
  text: string;
  source: MemorySource;
  recorded_at: number;
  /** "怎么得知" line. */
  how: string;
  /** Raw evidence refs (`quote:{date}:{words}`, `episode:{id}@{date}`, `agent_run:…`). */
  evidence: string[];
  /** The `episode:{id}@{date}` refs of `evidence`. */
  episode_refs: Array<{ id: string; date: string }>;
  /** 不再提及. */
  quiet: boolean;
}

/** `GET /memory` counts by source. */
export type FactCounts = MemoryResponse['counts'];

/** `/episodes?date=` row. */
export interface Episode {
  /** String of the backend int id. */
  id: string;
  start: number;
  /** Null while ongoing. */
  end: number | null;
  title: string;
  apps: string[];
  description?: string;
}

/** Foreground time per app (attention summary); sums to ≤ active_s. */
export interface AppTime {
  app: string;
  seconds: number;
}

export interface Conversation {
  id: string;
  character_id: string;
  title: string;
  /** Derived from pinned and updated_at against the adapter's clock, in the display language. */
  group: string;
  updated_at: number;
  created_at: number;
  /** Send back as expected_version; goes up by one on every PUT. */
  revision: number;
  pinned: boolean;
  /** The program the user talks to there; null: she herself. */
  pilot: string | null;
  /** Its character's active conversation. */
  active: boolean;
  turn_count: number;
  preview: string;
  archived: boolean;
}

/** One entry in a conversation stream. */
export type Message =
  /** `emote`: the id of the emote he sent, whose meaning text is. */
  | { kind: 'me'; at: number; text: string; turn_id?: string; emote?: string }
  /** `turn_id`: the `/trace/turns` row of this reply; absent when trace cannot pair it. */
  | { kind: 'ai'; at: number; text: string; turn_ms: number; turn_id?: string; state?: string; source?: string; character_id?: string; sticker?: string; guide_actions?: readonly WireGuideAction[]; learned?: WireTurn['learned']; files?: WireTurn['files']; used?: WireTurn['used'] };

/** `/trace/turns` row. */
export interface Turn {
  /** trace_id. */
  id: string;
  turn_id: string;
  started_at: number;
  source: string;
  result: TurnResult;
  trace_result?: string;
  duration_ms: number;
}
