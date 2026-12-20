// The bridge's `character` ops: the roster, switching, and the packages, motions, outfits and MMD list a character holds.
import type { CharacterLayer, ImportedMotionsResult, MotionImportResult, MotionPlaylist, MotionRemoveResult, MotionRenameResult,
  OutfitImportResult, OutfitRemoveResult } from './avatarDetails';
import type { ImportStateOps } from './mmd';
import type { Unsubscribe } from './protocol';

export interface CharacterAppearance {
  id: string;
  name: string;
  desc: string;
  kind?: 'original' | 'imported';
  /** Imported only: its import report's warning codes. */
  warnings?: string[];
  /** `agentic-complex-ui://app/characters/<id>/looks/<appearance id>.png`: a half-length thumbnail of her in it; absent when there is none. */
  thumb?: string;
  /** Imported only: when it was imported, in epoch milliseconds; absent when its import record cannot be read. */
  importedAt?: number;
}

export interface CharacterEntry {
  id: string;
  name: string;
  /** Latin name for the nameplate. */
  en: string;
  /** The package's version (character.json `version`). */
  version?: string;
  /** The installed package is unreadable and can be removed or repaired by reimport. */
  damaged?: boolean;
  appearances: CharacterAppearance[];
  active: boolean;
  /** The package has a voice profile; without one she only shows text and never speaks (agentd `voice_enabled`). */
  voice: boolean;
  /** The package has showcase data (`interaction/stage.json`): her 3D stage draws the training room's lattice, floor curves and shadow. */
  stage?: boolean;
  /** `agentic-complex-ui://app/characters/<id>/head.png`; absent when the package has no head. */
  head?: string;
  /** `agentic-complex-ui://app/characters/<id>/portrait.png` (≤1024 px); absent when the package has no portrait. */
  portrait?: string;
  /** The current character only, and only when her appearance has outfit layers. */
  layers?: CharacterLayer[];
  /** Bytes of every file in her package: what uninstalling her frees. */
  bytes?: number;
  /** When her package was installed, in epoch milliseconds. */
  installedAt?: number;
  /** The user's imports in her package: outfit mods, and motions with dances counted among them. */
  imports?: { outfits: number; motions: number };
  /** The 性别 field of her game data (`game-data/profile.json`), 女 or 男; absent when it says neither or there is none. */
  gender?: 'female' | 'male';
}

/** Switch result; a rejection names the CharacterSwitch stage it stopped at, why (a code of protocol/errors/errors.json) and
 *  the raw `detail` when the layer gave one. */
export type CharacterSwitchResult = { ok: true } | { ok: false; stage: 'prepare' | 'avatar' | 'commit'; reason: string; detail?: string };

/** A package's relation to the installed package of its id (character_tool `check`). */
export type PackageRelation = 'new' | 'newer' | 'older' | 'same' | 'same_version_different_content' | 'damaged';

/** One package a check found; `error` (character_tool's reason) when it could not be read. `file` is the picked path's name.
 *  `installedImports` counts the user's live outfit and motion imports in the installed package of its id. */
export type PackageCandidate = { index: number; source: string; file: string } & (
  | { id: string; name: string; incomingVersion: string; installedVersion: string | null; relation: PackageRelation;
    installedImports: { outfits: number; motions: number } }
  | { error: string }
);

/** `reason` is `cancelled`, or why nothing was found or checked. */
export type PackageCheckResult = { ok: true; token: string; candidates: PackageCandidate[] } | { ok: false; reason: string };

/** Each candidate of the check, in its order: a skipped one's `reason` is `not_selected`, `same` or `not_replaced`, a failed
 *  one's the tool's failure. */
export interface PackageOutcome {
  index: number;
  source: string;
  /** The display name; the file name of one the check could not read. */
  name: string;
  id: string | null;
  outcome: 'installed' | 'skipped' | 'failed';
  reason?: string;
  /** An installed one's: the names of the replaced package's imports it could not take. */
  notCarriedOver?: string[];
}

/** `reason` when nothing ran: a stale token, a running switch or import, a missing library or component. */
export type PackageInstallResult = { ok: true; results: PackageOutcome[] } | { ok: false; reason: string };

export interface PackageCleanup {
  id: string;
  intent: string;
  stage: 'facts' | 'state' | 'complete' | 'superseded' | 'unknown';
  detail?: string;
}

type PackageRemoval = { ok: boolean; reason?: string; forgetFailed?: string; cleanup?: PackageCleanup; cleanups?: PackageCleanup[] };

export type CharacterOps = ImportStateOps & {
  list(): Promise<CharacterEntry[]>;
  /** New wardrobe pictures of `character`'s looks are on disk: list again to get their `thumb`. */
  onLooks(cb: (e: { character: string }) => void): Unsubscribe;
  switchTo(id: string): Promise<CharacterSwitchResult>;
  /** `checkPackages` and `installPackages`. */
  importPackage(request: Extract<PackageImportRequest, { step: 'check' }>): Promise<PackageCheckResult>;
  importPackage(request: Extract<PackageImportRequest, { step: 'install' }>): Promise<PackageInstallResult>;
  /** Uninstalls a package, or resumes previously authorized cleanup without uninstalling a package again. `catalog_changed`
   *  when the package is not damaged or healthy as the page last read it; nothing is removed. */
  removePackage(id: string | { id: string; damaged: true } | { id: string; intent: string } | { recover: true }, forget?: boolean): Promise<PackageRemoval>;
  /** Writes `id`'s package where the user picks, without the appearances imported on this machine (`stripped` counts them). */
  exportPackage(id: string): Promise<{ ok: true; file: string; stripped: number } | { ok: false; reason: string; detail?: string }>;
  importMotion(): Promise<MotionImportResult>;
  /** Her library motion `id` (agentd's `/motions/library`) joins `character`'s motion table; `title` names it while it runs. Resolves once the avatar is back with it; `already_imported` when it is there. */
  addHerMotion(character: string, id: string, title: string): Promise<MotionImportResult>;
  importOutfit(): Promise<OutfitImportResult>;
  removeOutfit(character: string, appearanceId: string): Promise<OutfitRemoveResult>;
  /** `character` is the one the page shows; another current character answers `{ok: false, reason: 'character_changed'}`, as renameMotion and removeMotion do. */
  listImportedMotions(character: string): Promise<ImportedMotionsResult>;
  /** `id` is 1–64 bytes; `title` is trimmed and must then be 1–64 characters, else the call rejects with `bad_args`. */
  renameMotion(character: string, id: string, title: string): Promise<MotionRenameResult>;
  removeMotion(character: string, id: string): Promise<MotionRemoveResult>;
  /** `character_changed` when another character is current. */
  getPlaylist(character: string): Promise<MotionPlaylist>;
  setPlaylist(character: string, p: MotionPlaylist): Promise<{ ok: true }>;
  /** The emotion poses the current character's face can show, in her package's order; none for a package without them. */
  expressions(): Promise<CharacterExpression[]>;
};

/** An emotion pose of her package: `id` its pose name for `avatar.preview.facial`, `name` the game's emotion key (`happym`). */
export interface CharacterExpression {
  id: string;
  name: string;
}

/** The prompt limit of `motion.tryGenerate`, in characters. */
export const MOTION_PROMPT_MAX = 300;

/** `seconds`: the clip's length. `no_service`: no motion model is connected; `invalid`: agentd refused the prompt; `offline`: agentd
 *  did not answer; else agentd's reason (`generate_failed`, `retarget_failed`, …). */
export type MotionTryResult = { ok: true; id: string; seconds: number } | { ok: false; reason: string };

/** Main surface only. */
export interface MotionOps {
  /** Generates a clip of the current character from `prompt` (at most MOTION_PROMPT_MAX characters) with the motion model. */
  tryGenerate(prompt: string): Promise<MotionTryResult>;
}

/** The installed pack and the voice she now speaks with. `reason`: `cancelled`, `offline` (agentd did not answer), the result's
 *  error (`invalid_pack`, `base_mismatch`, `voice_id_mismatch`, `disk_full`, `unreachable`, `timeout`, `http_<n>` …) or
 *  agentd's error code (`no_tts`, `invalid_payload`, `unknown_character` …). */
export type VoicePackImportResult =
  | { ok: true; voiceId: string; version: string; languages: string[]; bound: { voiceId: string; language: string } }
  | { ok: false; reason: string; detail?: string };

/** Main surface only. */
export interface VoiceOps {
  /** Opens the file panel for one `.endfield-voice` pack, uploads it to the voice service and binds it to `character`; the
   *  upload and install show on `character.onImport` as kind `voice`. */
  importPack(o: { character: string }): Promise<VoicePackImportResult>;
}

export type MocapEngine = 'auto' | 'instant' | 'gemx_fah';

export interface MocapCaptureOptions {
  handle?: string;
  engine?: MocapEngine;
  includeHands?: boolean;
  includeFace?: boolean;
  animeStyle?: boolean;
  maxSeconds?: number;
}

export interface MocapQuality {
  frames?: number;
  fps?: number;
  finger_lateral_max_deg?: number;
  self_collision_frames?: number;
  stance_hover_mm?: number | null;
  foot_slide_mm_per_step?: number | null;
  contact_transitions?: number;
  leg_max_step_deg?: number;
  finite?: boolean;
}

export type MocapCaptureResult =
  | {
      ok: true;
      id: string;
      seconds: number;
      frames: number;
      engine: string;
      hasHands: boolean;
      hasFace: boolean;
      faceFrames: number;
      quality: MocapQuality;
      timingMs: Record<string, number>;
    }
  | { ok: false; reason: string };

export interface MocapScreenSource {
  id: string;
  name: string;
  kind: 'screen' | 'window';
  thumbnailDataUrl: string;
}

export interface MocapLiveFrameOptions {
  streamId: string;
  includeHands?: boolean;
  includeFace?: boolean;
  animeStyle?: boolean;
}

export type MocapLiveFrameResult =
  | {
      ok: true;
      streamId: string;
      preview: string;
      dt: number;
      detected: boolean;
      detectedFace: boolean;
      hasHands: boolean;
      hasFace: boolean;
      faceControls: number;
      delivered: boolean;
      timingMs: Record<string, number>;
    }
  | { ok: false; streamId: string; reason: string };

export interface MocapLiveStopResult {
  ok: boolean;
  streamId: string;
}

/** Main surface only. */
export interface MocapOps {
  /** Captures full-body, 3D hands and facial motion from a picked video handle via the mocap service. */
  captureVideo(options: MocapCaptureOptions): Promise<MocapCaptureResult>;
  /** Lists capturable desktop screens and windows for live real-time imitation. */
  listSources(): Promise<MocapScreenSource[]>;
  /** Streams a single captured video frame through the mocap service and onto the desktop host. */
  pushFrame(options: MocapLiveFrameOptions): Promise<MocapLiveFrameResult>;
  /** Counts a live imitation as running from before its screen capture is asked for, until `stopLive` of the same stream. */
  startLive(options: { streamId: string; sourceId: string }): Promise<MocapLiveStopResult & { reason?: string }>;
  /** Ends the active live imitation stream and releases host pose override. */
  stopLive(options?: { streamId?: string }): Promise<MocapLiveStopResult>;
}

/** `character.importPackage`'s argument for a batch. */
export type PackageImportRequest =
  | { step: 'check'; folder: boolean }
  | { step: 'install'; token: string; items: { index: number; replace: boolean }[] };

/** Opens the picker (files, folders or both; with the `filesOrFolderPicker` capability off a folder when `folder`, else files)
 *  and checks each package found: a picked package file, and in a picked folder each `.acchar` directly in it. Nothing is
 *  written. */
export const checkPackages = (ops: Pick<CharacterOps, 'importPackage'>, folder: boolean): Promise<PackageCheckResult> =>
  ops.importPackage({ step: 'check', folder });

/** Installs the listed candidates of the check `token` names, in turn, an installed one replaced only where `replace`; the import
 *  events title each `第 i/N 个：名字`. The token is spent. */
export const installPackages = (ops: Pick<CharacterOps, 'importPackage'>, token: string, items: { index: number; replace: boolean }[]):
  Promise<PackageInstallResult> => ops.importPackage({ step: 'install', token, items });
