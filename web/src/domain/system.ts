// Character, diagnostics and settings entities. All times are epoch milliseconds.
import type { PermissionState } from '../bridge/protocol';
import type { RuntimeBackend } from './states';
import type { PermissionKind } from '../../../protocol/ui-bridge/shell.mts';

export interface CharacterProfile {
  id: string;
  name: string;
  en: string;
  active: boolean;
  damaged?: boolean;
  /** `CharacterEntry.outdated`. */
  outdated?: 'import' | 'rebuild';
  /** `CharacterEntry.head`. */
  head?: string;
  /** `CharacterEntry.bytes`. */
  bytes?: number;
  keptBytes?: number;
}

/** Link health: agentd → kernel / host / voice branches. */
export interface Health {
  agentd: { up: boolean; started_at: number };
  runtime: { ready: boolean; name: string; error: string | null };
  avatar: { up: boolean };
  /** unknown: not checked yet. */
  voice: { state: 'unknown' | 'probing' | 'ready' | 'cold' | 'unreachable' | 'off'; reason?: string | null };
}

/** One second of rendering, with the target and the render scale (percent) the host reported for that sample. */
export interface RenderSample {
  at: number;
  fps: number;
  target_fps: number | null;
  p95_ms: number | null;
  render_scale: number | null;
}

/** The proactive lines of one category the gate refused, and what each waits for, in words. */
export interface HeldLines {
  key: string;
  label: string;
  waits: string[];
}

/** Kernel runtime (`/character/runtime` installed_runtimes + available_backends). */
export interface RuntimeInfo {
  id: RuntimeBackend;
  /** available_backends title. */
  name: string;
  path: string | null;
  version: string | null;
  entry_supported: boolean;
  /** Null when native login is not needed (Pi or the selected API-key mode). */
  authenticated: boolean | null;
  /** installed_runtimes login_command: the shell command that signs in this CLI; null for a bundled runtime or Pi. */
  login_command?: string | null;
  runtime_source?: string;
  available?: boolean;
  reason?: string | null;
  /** agentd's first discovery scan has not ended and found no program for it yet: not looked for, not missing. */
  pending?: boolean;
}

/** Permission row with the features it unlocks. */
export interface PermissionRow {
  kind: PermissionKind;
  label: string;
  state: PermissionState;
  features: string[];
}
