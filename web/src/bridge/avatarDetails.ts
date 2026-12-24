// `avatar.details()`, `avatar.actions()`, `avatar.setActionSwitches()` and playlist reply types, re-exported by protocol.ts.

/** The avatar host's last C3 `pipeline`. */
interface AvatarPipelineDetails {
  character: string;
  appearance: string;
  /** The appearance asked for when the host fell back to another; else null. */
  fallbackRequested: string | null;
  ssaa: number;
  shadowResolution: number;
  outline: string;
  /** Render settings the host could not apply, by key. */
  unsupported: string[];
  fpsRequested: number;
  fpsTarget: number;
  /** Why rendering is suspended (`system_sleep`, `screen_sleep`, `session_inactive`, `switching`); null while it runs. */
  suspended: string | null;
  gpuAllocatedMB: number;
  framesSubmitted: number;
  clip: string | null;
  error: string | null;
}

/** `avatar.details()`: what the avatar host reported about itself; null where it reported nothing yet. */
export interface AvatarDetails {
  renderer: string | null;
  /** The host build's git revision. */
  build: string | null;
  pipeline: AvatarPipelineDetails | null;
  /** Window position in screen points and its scale. */
  placement: { x: number; y: number; scale: number } | null;
  /** The renderer and the shell both take live poses (实时跟跳); null before the renderer's hello. */
  livePose: boolean | null;
}

export interface AvatarAction {
  id: string;
  label: string;
  /** The saved switch, else the package's. */
  enabled: boolean;
  /** Group the action belongs to. */
  section?: string;
  /** The character package lacks this action. */
  missing?: boolean;
  /** Why the action must stay on, when it must. */
  requiredReason?: string;
  trigger?: string | null;
  durationS?: number | null;
  missingReason?: string | null;
  playable?: boolean;
  /** C3 `motion_media`: the media tracks the renderer plays with it; only on actions that have them. */
  media?: { bgm: boolean; face: boolean; camera: boolean };
  /** The clips her programs do not play while the switch is off. */
  clips?: string[];
}

/** `character.getPlaylist`/`setPlaylist`: the one MMD list of every character (config.json `motion_playlist`). */
export interface MotionPlaylist {
  /** Action ids, 1–64 bytes each, at most 192. */
  items: string[];
  /** `shuffle` plays every item once a round in a random order, round after round. */
  loop: 'off' | 'one' | 'all' | 'shuffle';
  speed: 0.5 | 1 | 2;
}

/** `avatar.playPlaylist`: `reason` is `empty` (no item she can play from `start` on, or no show to `resume`) or `not_started` (the avatar took nothing). */
export type PlaylistPlayResult = { ok: true } | { ok: false; reason: string };

/** `avatar.playlistState`: the item playing now; `index` and `id` are null while the list is idle, and `index` is null when a single slot plays an action not in the list. `resume` is the item the last show stopped at before its end, while the list still has it and nothing of it plays. */
export interface PlaylistState {
  playing: boolean;
  index: number | null;
  id: string | null;
  resume: string | null;
}

/** Reply of setActionSwitches: the switches now in effect, the changes not taken, and why. */
export interface AvatarSwitchReply {
  switches: Record<string, boolean>;
  adjusted: Array<{ id: string; reason: string }>;
}

/** An action `character.import` added to the current character. */
export interface ImportedMotion {
  id: string;
  title: string;
  durationS: number;
  hasBgm: boolean;
  format: string;
  warnings: string[];
}

/** A motion's import: on success the avatar loads again with the action.
 * `reason`: `cancelled`, or motion_tool's code (`too_many_actions`, `too_many_media`, `bad_vmd`, `too_long`, `missing_bones`, `busy`, `validate_failed`, `internal`, `unsupported_format`, `bad_source`, `no_animation`, `unmapped_skeleton`, `already_imported`); `detail` says what went wrong. */
export type MotionImportResult = { ok: true; action: ImportedMotion } | { ok: false; reason: string; detail?: string };

/** A motion file's import: an action for each of its motions; `failed` names those that did not come while others did. */
export type MotionFileResult = { ok: true; actions: ImportedMotion[]; failed: { title: string; reason: string; detail: string }[] } | { ok: false; reason: string; detail?: string };

/** An appearance's import (`character.outfitFolder`: from the mod folder the user picks): on success the avatar loads again with it.
 * A cancel answers `{ok: false, reason: 'cancelled'}`, as the other imports do; a failure rejects with a BridgeError whose code is outfit_tool's
 * reason (`texture_mismatch`, `unmapped_component`, `validate_failed`, `busy`, …). */
export type OutfitImportResult = {
  ok: true;
  appearance: { id: string; name: string };
  /** The import report's codes for parts of the mod it left out: `texture_unbound:<file>`, `needs_mips:<file>`, …; empty when none. */
  warnings: string[];
} | { ok: false; reason: 'cancelled' };

/** `character.removeOutfit`: the avatar loads again without the imported appearance, its mod settings and its textures.
 * A failure rejects with a BridgeError whose code is outfit_tool's reason (`not_imported`, `busy`, `validate_failed`, `internal`, …). */
export interface OutfitRemoveResult { ok: true; appearance: { id: string } }

/** A motion `character.listImportedMotions` found in the current character's action menu. */
export interface ImportedMotionEntry {
  id: string;
  clip: string;
  title: string;
  format: string;
  durationS: number;
  hasBgm: boolean;
  createdAt: string | null;
  warnings: string[];
}

/** A failed motion library call: motion_tool's code (`unknown_action`, `not_imported`, `bad_title`, `busy`, `validate_failed`, `internal`, …). */
type MotionEditFailure = { ok: false; reason: string; detail?: string };

/** `character.listImportedMotions`: the current character's imported motions, in action menu order. */
export type ImportedMotionsResult = { ok: true; motions: ImportedMotionEntry[] } | MotionEditFailure;

/** `character.renameMotion`: `title` is the name kept now. */
export type MotionRenameResult = { ok: true; id: string; title: string } | MotionEditFailure;

/** `character.removeMotion`: the avatar loads again without the motion. */
export type MotionRemoveResult = { ok: true; id: string } | MotionEditFailure;
