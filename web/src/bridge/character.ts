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
  /** Readable, yet the renderer did not load it: why, as a protocol/errors code; gone once she is shown or her package file changes. */
  loadFailure?: { code: string; detail?: string };
  appearances: CharacterAppearance[];
  active: boolean;
  /** The package has a voice profile; without one she only shows text and never speaks (agentd `voice_enabled`). */
  voice: boolean;
  /** The package has showcase data (`interaction/stage.json`): her 3D stage draws the training room's lattice, floor curves and shadow. */
  stage?: boolean;
  /** `agentic-complex-ui://app/characters/<id>/head.png`; absent when the package has no head. */
  head?: string;
  /** `agentic-complex-ui://app/characters/<id>/portrait.png` (the package's own file); absent when the package has no portrait. */
  portrait?: string;
  /** The current character only: the user's outfits her package lacks; `folder`: their mod folder is kept, and this version cannot take it. */
  missingOutfits?: { id: string; name: string; folder: boolean }[];
  /** The current character only, and only when her appearance has outfit layers. */
  layers?: CharacterLayer[];
  /** Bytes of every file of hers: her package and what the library keeps of the user's imports. */
  bytes?: number;
  /** Those of `bytes` that stay when she is uninstalled without her data. */
  keptBytes?: number;
  /** When her package was installed, in epoch milliseconds. */
  installedAt?: number;
  /** The user's imports in her package: outfit mods, and motions with dances counted among them. */
  imports?: { outfits: number; motions: number };
  /** The 性别 field of her game data (`game-data/profile.json`), 女 or 男; absent when it says neither or there is none. */
  gender?: 'female' | 'male';
  /** Only a character made from the user's own model has one. */
  origin?: ModelOrigin;
}

/** character.json `origin`: the model a character was made from; `base` is the character whose motions and light it took. */
export interface ModelOrigin {
  kind: 'model';
  base: string;
  author: string | null;
  version: string | null;
  license: Record<string, unknown>;
}

/** Switch result; a rejection names the CharacterSwitch stage it stopped at, why (a code of protocol/errors/errors.json) and
 *  the raw `detail` when the layer gave one. */
export type CharacterSwitchResult = { ok: true } | { ok: false; /** null: the switch did not begin. */ stage: 'avatar' | 'commit' | null; reason: string; detail?: string };

/** A package's relation to the installed package of its id (character_tool `check`). */
export type PackageRelation = 'new' | 'newer' | 'older' | 'same' | 'same_version_different_content' | 'damaged';

/** What a package holds; the pictures are data URLs. */
export interface PackageAbout {
  head: string | null;
  portrait: string | null;
  profile: { key: string; label: string; value: string | null }[];
  appearances: { id: string; name: string | null }[];
  motions: number;
  expressions: number;
  voiceLanguages: string[];
  /** Who she is, in her package's words; empty when it says nothing. */
  persona: string;
  bytes: number;
  origin: ModelOrigin | null;
}

/** One package a check found; `error` (character_tool's reason) when it could not be read. `file` is the picked path's name.
 *  `installedImports` counts the user's live outfit and motion imports in the installed package of its id; `ownModel`: it is
 *  a model of the user's own, whose kept source goes with it;
 *  `outfitsLeft`: her outfits this version can take only from their mod folder, which is not kept. */
export type PackageCandidate = { index: number; source: string; file: string } & (
  | { id: string; name: string; incomingVersion: string; installedVersion: string | null; relation: PackageRelation;
    installedImports: { outfits: number; motions: number }; outfitsLeft: { id: string; name: string }[]; ownModel: boolean;
    /** `character.import` only. */
    about?: PackageAbout }
  | { error: string }
);

/** Each candidate of the check, in its order: a skipped one's `reason` is `not_selected`, `same` or `not_replaced`, a failed
 *  one's the tool's failure. */
interface PackageOutcome {
  index: number;
  source: string;
  /** The display name; the file name of one the check could not read. */
  name: string;
  id: string | null;
  outcome: 'installed' | 'skipped' | 'failed';
  reason?: string;
  /** What the tool said of its failure beside the code in `reason`. */
  detail?: string;
  /** An installed one's: the names of the replaced package's imports it could not take, which wait for the next. */
  notCarriedOver?: string[];
  /** Of outfits it could not take that need their mod folder again: a file of theirs was missing. */
  notKept?: string[];
  /** An installed one's: how many of the replaced package's motion chain edits it could not take; absent from an older shell. */
  chainEditsNotCarriedOver?: number;
}

/** `reason` when nothing ran: a stale token, a running switch or import, a missing library or component. */
export type PackageInstallResult = { ok: true; results: PackageOutcome[] } | { ok: false; reason: string; detail?: string };

export type HeldKind = 'package' | 'model' | 'motion' | 'dance' | 'outfit';

/** Whether an installed character can lend a model its motions and light: `reason` says why not, `lacks` the kinds of material missing. */
export interface ModelBase {
  id: string;
  name: string;
  usable: boolean;
  reason: 'no_material' | 'clip' | 'imported' | 'no_body' | 'damaged' | null;
  lacks: string[];
}

/** A 3D model file as model_tool inspect read it; `thumbnail` is a data URL. */
export interface HeldModel {
  format: 'vrm1' | 'vrm0' | 'pmx' | 'glb' | 'gltf' | 'fbx' | 'vrm';
  /** The model files of an archive or a folder, and the one read. */
  members: string[];
  member: string;
  info: { name: string | null; author: string | null; version: string | null; comment: string | null; license: Record<string, unknown>;
    /** Whether the licence allows changes; null when it does not say. */
    mayChange: boolean | null; thumbnail: string | null };
  body: { bones: boolean; missing: string[]; expressions: number; eyes: boolean; swings: boolean };
  /** `<code>:<name>` of each part of the model the conversion does without. */
  leftOut: string[];
  missingTextures: string[];
  triangles: number;
  bytes: number;
  /** Absent when the model could not be read. */
  bases?: ModelBase[];
  base?: string | null;
}

/** One file of an inspection that is no package. `kind` null: nothing known, `error` says why; `also`: what else it can be imported as. */
export interface HeldFile {
  index: number;
  file: string;
  kind: HeldKind | null;
  also: HeldKind[];
  model: HeldModel | null;
  error: { code: string; detail: string } | null;
}

type Refused = { ok: false; reason: string; detail?: string };

/** `character.import`'s inspection: packages by candidate, every other file; `reason` `cancelled` also when a later one took its place. */
export type ImportInspection = { ok: true; task: string; files: HeldFile[]; packages: PackageCandidate[] } | Refused;

/** The character a model became; `notCarriedOver` names the imports a rebuilt one lost, `chainEditsNotCarriedOver` counts the
 *  motion chain edits it lost. */
export type ModelImportResult = { ok: true; id: string; name: string; leftOut: string[]; notCarriedOver?: string[]; notKept?: string[]; chainEditsNotCarriedOver?: number } | Refused;

/** What to inspect: the panel's choice (files, folders or both; with the `filesOrFolderPicker` capability off a folder when `folder`, else files), a drop on her by its token, the kept source of an installed
 *  character, or another model file of an inspected one. */
export type InspectRequest = { step: 'inspect' } & ({ folder: boolean } | { drop: string } | { rebuild: string } | { task: string; index: number; member: string });

export interface LibraryChange { id: string; until: number; bytes: number; characters: { id: string; name: string; kind: 'imported' | 'updated' | 'removed' | 'edited' }[] }

export interface PackageCleanup {
  id: string;
  intent: string;
  stage: 'facts' | 'state' | 'complete' | 'superseded' | 'unknown';
  detail?: string;
}

type PackageRemoval = { ok: boolean; reason?: string; detail?: string; forgetFailed?: string; cleanup?: PackageCleanup; cleanups?: PackageCleanup[] };

export type CharacterOps = ImportStateOps & {
  list(): Promise<CharacterEntry[]>;
  /** New wardrobe pictures of `character`'s looks are on disk: list again to get their `thumb`. */
  onLooks(cb: (e: { character: string }) => void): Unsubscribe;
  switchTo(id: string): Promise<CharacterSwitchResult>;
  /** The one import of any file: tells what each file holds and writes nothing. `files` are those of a drop on the page. */
  import(request: InspectRequest | { step: 'inspect' }, files?: File[]): Promise<ImportInspection>;
  /** Installs the packages `items` of an inspection, in turn, an installed one replaced only where `replace`; the import events
   *  title each `第 i/N 个：名字`. */
  import(request: { step: 'start'; task: string; items: { index: number; replace: boolean }[] }): Promise<PackageInstallResult>;
  /** Makes a character of the model `index`, outside the switch; a rebuild keeps her name. */
  import(request: { step: 'start'; task: string; index: number; as: 'model'; name: string; base: string }): Promise<ModelImportResult>;
  /** Adds the motion or the appearance to the current character; `character_changed` when she is not `character`. */
  import(request: { step: 'start'; task: string; index: number; as: 'motion'; character: string }): Promise<MotionImportResult>;
  import(request: { step: 'start'; task: string; index: number; as: 'outfit'; character: string }): Promise<OutfitImportResult | Refused>;
  /** The files `indices` handed to the dance page together as `drop`. */
  import(request: { step: 'start'; task: string; indices: number[]; as: 'dance' }): Promise<{ ok: true; drop: string } | Refused>;
  /** Stops a model's conversion and answers once it is gone; false once it installs. */
  import(request: { step: 'cancel'; task: string }): Promise<{ ok: boolean }>;
  /** Uninstalls a package, or resumes previously authorized cleanup without uninstalling a package again. `catalog_changed`
   *  when the package is not damaged or healthy as the page last read it; nothing is removed. */
  removePackage(id: string | { id: string; damaged: true } | { id: string; intent: string } | { recover: true }, forget?: boolean, more?: boolean): Promise<PackageRemoval>;
  /** The last change to the library while `undo` can take it back: until the next one, `until` (unix seconds) at most. `bytes`: the disk space kept for it. */
  lastChange(): Promise<LibraryChange | null>;
  undo(): Promise<{ ok: true } | { ok: false; reason: string; detail?: string }>;
  /** Writes `id`'s package where the user picks, without the appearances imported on this machine (`stripped` counts them). */
  exportPackage(id: string): Promise<{ ok: true; file: string; stripped: number } | { ok: false; reason: string; detail?: string }>;
  importMotion(): Promise<MotionImportResult>;
  /** Her library motion `id` (agentd's `/motions/library`) joins `character`'s motion table; `title` names it while it runs. Resolves once the avatar is back with it; `already_imported` when it is there. */
  addHerMotion(character: string, id: string, title: string): Promise<MotionImportResult>;
  importOutfit(): Promise<OutfitImportResult>;
  /** The user picks the mod folder `appearanceId` was imported from: kept for her next versions, and she gets the outfit if her package lacks it. */
  outfitFolder(character: string, appearanceId: string): Promise<OutfitImportResult>;
  removeOutfit(character: string, appearanceId: string): Promise<OutfitRemoveResult>;
  /** `character` is the one the page shows; another current character answers `{ok: false, reason: 'character_changed'}`, as renameMotion and removeMotion do. */
  listImportedMotions(character: string): Promise<ImportedMotionsResult>;
  /** `id` is 1–64 bytes; `title` is trimmed and must then be 1–64 characters, else the call rejects with `bad_args`. */
  renameMotion(character: string, id: string, title: string): Promise<MotionRenameResult>;
  /** `more`: undo takes it back with the last change. */
  removeMotion(character: string, id: string, more?: boolean): Promise<MotionRemoveResult>;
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

/** `seconds`: the clip's length. `no_service`: no motion model is connected; `invalid`: agentd refused the prompt; `offline`: agentd
 *  did not answer; else agentd's reason (`generate_failed`, `retarget_failed`, …). */
type MotionTryResult = { ok: true; id: string; seconds: number } | { ok: false; reason: string };

/** Main surface only. */
export interface MotionOps {
  /** Generates a clip of the current character from `prompt` (at most MOTION_PROMPT_MAX characters) with the motion model. */
  tryGenerate(prompt: string): Promise<MotionTryResult>;
}

/** The installed pack and the voice she now speaks with. `reason`: `cancelled`, `offline` (agentd did not answer), the result's
 *  error (`invalid_pack`, `base_mismatch`, `voice_id_mismatch`, `disk_full`, `unreachable`, `timeout`, `http_<n>` …) or
 *  agentd's error code (`no_tts`, `invalid_payload`, `unknown_character` …). */
type VoicePackImportResult =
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

interface MocapQuality {
  frames?: number;
  fps?: number;
  finger_lateral_max_deg?: number;
  self_collision_frames?: number;
  foot_slide_mm_per_step?: number | null;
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

interface MocapLiveFrameOptions {
  streamId: string;
  includeHands?: boolean;
  includeFace?: boolean;
  animeStyle?: boolean;
}

type MocapLiveFrameResult =
  | {
      ok: true;
      streamId: string;
      /** A picture of the followed window; absent between two of them. */
      preview?: string;
      dt: number;
      /** From taking the picture until its pose went to the desktop host. */
      latencyMs: number;
      detected: boolean;
      detectedFace: boolean;
      hasHands: boolean;
      hasFace: boolean;
      faceControls: number;
      delivered: boolean;
      timingMs: Record<string, number>;
    }
  | { ok: false; streamId: string; reason: string };

interface MocapLiveStopResult {
  ok: boolean;
  streamId: string;
}

/** Main surface only. */
export interface MocapOps {
  /** Captures full-body, 3D hands and facial motion from a picked video handle via the mocap service. */
  captureVideo(options: MocapCaptureOptions): Promise<MocapCaptureResult>;
  /** Lists capturable desktop screens and windows for live real-time imitation. */
  listSources(): Promise<MocapScreenSource[]>;
  /** The newest pose result of the live follow not given yet, else its next one. The follow takes its own pictures and drives
   *  the desktop host by itself, from the first call on; each call sets its options. */
  pushFrame(options: MocapLiveFrameOptions): Promise<MocapLiveFrameResult>;
  /** Counts a live imitation as running from before its screen capture is asked for, until `stopLive` of the same stream. */
  startLive(options: { streamId: string; sourceId: string }): Promise<MocapLiveStopResult & { reason?: string }>;
  /** Ends the active live imitation stream and releases host pose override. */
  stopLive(options: { streamId: string }): Promise<MocapLiveStopResult>;
}
