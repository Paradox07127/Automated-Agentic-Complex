// `avatar.details()`, `avatar.actions()`, `avatar.setActionSwitches()` and playlist reply types, re-exported by protocol.ts.

/** `avatar.details()`: why rendering is suspended (`system_sleep`, `screen_sleep`, `session_inactive`, `switching`); null while it runs or before the host said. */
export interface AvatarDetails {
  suspended: string | null;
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
  /** C3 `motion_media`: the music and the face the renderer plays with an imported motion. */
  media?: { bgm: boolean; face: boolean };
  /** The clips her programs do not play while the switch is off. */
  clips?: string[];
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
  /** Why a dance came without the stage chosen for it: what the tool says of the stage. */
  stageError?: string;
  /** The pictures the stage chosen for a dance goes without: `missing_texture:<name>`, `image_format:<name>`. */
  stageLeftOut?: string[];
  /** A dance: the fonts its lyrics name that nobody has. */
  fontsMissing?: string[];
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
