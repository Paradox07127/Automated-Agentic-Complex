// The bridge's `character` ops: the roster, switching, and the packages, motions, outfits and MMD list a character holds.
import type { ImportedMotionsResult, MotionFileResult, MotionImportResult, MotionRemoveResult, MotionRenameResult,
  OutfitImportResult, OutfitRemoveResult } from './avatarDetails';
import type { ImportStateOps } from './mmd';
import type { Unsubscribe } from './protocol';

export interface CharacterAppearance {
  id: string;
  name: string;
  desc: string;
  kind?: 'original' | 'imported';
  /** Imported only: a model of the user's own, a package of its own and no mod; `outdated`: it is to be rebuilt. */
  ownModel?: boolean;
  origin?: ModelOrigin;
  damaged?: boolean;
  outdated?: 'rebuild';
  loadFailure?: { code: string; detail?: string };
  /** Imported only: its import report's warning codes. */
  warnings?: string[];
  /** `agentic-complex-ui://app/characters/<id>/looks/<appearance id>.png?<version>`: a half-length thumbnail of her in it; absent when there is none. */
  thumb?: string;
  /** Imported only: when it was imported, in epoch milliseconds; absent when its import record cannot be read. */
  importedAt?: number;
}

/** An addition of the user's; `music` has the id of the motion it plays with. */
export interface ExportItem {
  kind: 'outfit' | 'motion' | 'music';
  id: string;
  name: string;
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
  /** `damaged` only as its package is for another version of the app: whether a new package is imported or the kept model of the user's rebuilt. */
  outdated?: 'import' | 'rebuild';
  /** Readable, yet the renderer did not load it: why, as a protocol/errors code; gone once she is shown or her package file changes. */
  loadFailure?: { code: string; detail?: string };
  appearances: CharacterAppearance[];
  active: boolean;
  /** False when this package has no desktop model for the device. Independent of visibility and process health. */
  renderEnabled?: boolean | undefined;
  /** The package has a voice profile; without one she only shows text and never speaks (agentd `voice_enabled`). */
  voice: boolean;
  /** `agentic-complex-ui://app/characters/<id>/head.png`; absent when the package has no head. */
  head?: string;
  /** `agentic-complex-ui://app/characters/<id>/portrait.png` (the package's own file); absent when the package has no portrait. */
  portrait?: string;
  /** `…/card.webp`, the framed ground of 主页's card, dark on its left; absent when the package has none. */
  card?: string;
  /** The pictures she sends in the chat by name, `…/stickers/<name>.webp`; `fan`: not drawn by the game's makers. */
  stickers?: Record<string, { src: string; fan: boolean }>;
  /** The current character only: the user's outfits her package lacks; `folder`: their mod folder is kept, and this version cannot take it. */
  missingOutfits?: { id: string; name: string; folder: boolean }[];
  /** The current character only: the look she wore last, while her package lacks it; she puts it on again with a version that has it. */
  lostLook?: string;
  /** The current character only, and only when she has a weapon. */
  weaponShown?: boolean;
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

/** character.json `origin`: the model a character was made from; `base` is the character whose motions, shaders and light it took, absent for one
 *  drawn with the app's own. */
export interface ModelOrigin {
  kind: 'model';
  base?: string;
  author: string | null;
  version: string | null;
  license: Record<string, unknown>;
}

/** Switch result; a rejection names the CharacterSwitch stage it stopped at, why (a code of protocol/errors/errors.json) and
 *  the raw `detail` when the layer gave one. */
export type CharacterSwitchResult = { ok: true } | { ok: false; /** null: the switch did not begin. */ stage: 'avatar' | 'commit' | null; reason: string; detail?: string };

/** A package's relation to the installed package of its id (character_tool `check`). */
export type PackageRelation = 'new' | 'newer' | 'older' | 'same' | 'same_version_different_content';

/** What a package holds; the pictures are data URLs. */
export interface PackageAbout {
  head: string | null;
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
 *  `installedImports` counts the live outfit and motion imports in the installed package of its id, the outfits it came with included, none of a `damaged` one; `ownModel`: it is
 *  a model of the user's own, whose kept source goes with it;
 *  `outfitsLeft`: her outfits this version can take only from their mod folder, which is not kept. */
export type PackageCandidate = { index: number; file: string } & (
  | { id: string; name: string; incomingVersion: string; installedVersion: string | null; relation: PackageRelation;
    installedImports: { outfits: number; motions: number }; outfitsLeft: { id: string; name: string }[]; ownModel: boolean; damaged?: boolean;
    /** `character.import` only. */
    about?: PackageAbout }
  | { error: string }
);

/** Each candidate of the check, in its order: a skipped one's `reason` is `not_selected`, `same` or `not_replaced`, a failed
 *  one's the tool's failure. */
interface PackageOutcome {
  index: number;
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
}

/** `reason` when nothing ran: a stale token, a running switch or import, a missing library or component. */
export type PackageInstallResult = { ok: true; results: PackageOutcome[] } | { ok: false; reason: string; detail?: string };

export type HeldKind = 'package' | 'model' | 'motion' | 'dance' | 'outfit';

/** Whether an installed character can lend a model its motions and light: `reason` says why not, `lacks` the kinds of material missing. */
export interface ModelBase {
  id: string;
  name: string;
  usable: boolean;
  reason: 'no_material' | 'imported' | 'no_body' | 'damaged' | 'outdated' | null;
  lacks: string[];
  /** She has a voice of her own, which a new character can take. */
  voice: boolean;
  /** She has materials for parts painted with the model's textures. */
  materials: boolean;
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
  body: { bones: boolean; missing: string[]; expressions: number; eyes: boolean; swings: boolean;
    /** The file has rigid bodies and joints of its own that can move her. */
    physics: boolean;
    /** Its clothes are told from its skin, so that they can be made to come off. */
    garments: boolean };
  /** Of the kept source of an installed character: whether she swings by them now. */
  physics?: boolean;
  /** Of the same: whether her clothes can be pulled off now. */
  garments?: boolean;
  /** `<code>:<name>` of each part of the model the conversion does without. */
  leftOut: string[];
  missingTextures: string[];
  bytes: number;
  /** Absent when the model could not be read. */
  bases?: ModelBase[];
  /** The base to start with; null: none can lend, or the kept source borrows from none. */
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
  /** The name of a motion's music. */
  bgm?: string;
  /** The motions of a file that holds several. */
  takes?: { index: number; name: string; durationS: number }[];
}

type Refused = { ok: false; reason: string; detail?: string };

/** `character.import`'s inspection: packages by candidate, every other file; `reason` `cancelled` also when a later one took its place. */
export type ImportInspection = { ok: true; task: string; files: HeldFile[]; packages: PackageCandidate[] } | Refused;

/** The character or, with `look`, the look of `base` a model became; `notCarriedOver` names the imports a rebuilt one lost. */
export type ModelImportResult = { ok: true; id: string; name: string; leftOut: string[]; notCarriedOver?: string[]; notKept?: string[] } | Refused;

/** What to inspect: the panel's choice (files, folders or both; with the `filesOrFolderPicker` capability off a folder when `folder`, else files), a drop on her by its token, the kept source of an installed
 *  character, or another model file of an inspected one. */
export type InspectRequest = { step: 'inspect' } & ({ folder: boolean } | { drop: string } | { rebuild: string } | { task: string; index: number; member: string });

/** `version`: the one undo puts back, null for a character it takes away. */
export interface LibraryChange { id: string; until: number; bytes: number; characters: { id: string; name: string; kind: 'imported' | 'updated' | 'removed' | 'edited'; version: string | null }[] }

/** `forgotten`: her memories are deleted all the same. */
type PackageRemoval = { ok: true } | { ok: false; reason: string; detail?: string; forgotten?: boolean };

export type CharacterOps = ImportStateOps & {
  list(): Promise<CharacterEntry[]>;
  /** New wardrobe pictures of `character`'s looks are on disk: list again to get their `thumb`. */
  onLooks(cb: (e: { character: string }) => void): Unsubscribe;
  switchTo(id: string): Promise<CharacterSwitchResult>;
  /** Starts to load `id` while the user still confirms the switch to her; another takes her place, null releases her. */
  prepare(id: string | null): Promise<null>;
  /** The one import of any file: tells what each file holds and writes nothing. `files` are those of a drop on the page.
   *  A `folder` request answers the panel's choice unread, as the `drop` to inspect next. */
  import(request: { step: 'inspect'; task: string; index: number; member: string } | { step: 'inspect'; folder?: never }, files?: File[]): Promise<ImportInspection>;
  import(request: InspectRequest | { step: 'inspect' }, files?: File[]): Promise<ImportInspection | { ok: true; drop: string }>;
  /** Installs the packages `items` of an inspection, in turn, an installed one replaced only where `replace`; the import events
   *  title each `第 i/N 个：名字`. */
  import(request: { step: 'start'; task: string; items: { index: number; replace: boolean }[] }): Promise<PackageInstallResult>;
  /** Makes a character of the model `index`, with the app's own motions and light or, unless it is empty, those of `base` and what of hers is in `copy`, or with `look` a look that `base` wears; with `materials` it takes hers, with `physics` its file's own rigid bodies swing it, with `garments`, which says that the user confirms her an adult, her clothes can be pulled off; outside the switch.
   *  A rebuild keeps its name and what it is, but for `physics` and `garments`. */
  import(request: { step: 'start'; task: string; index: number; as: 'model'; name: string; base: string; look?: boolean; copy?: ('persona' | 'voice')[]; materials?: boolean; physics?: boolean; garments?: boolean }): Promise<ModelImportResult>;
  /** Asks for the music of the motion `index` and answers its name. */
  import(request: { step: 'music'; task: string; index: number }): Promise<{ ok: true; bgm: string } | Refused>;
  /** Adds the motion (of a file with several, those of `takes`), with its music when `music`, or the appearance to the current character; `character_changed` when she is not `character`. */
  import(request: { step: 'start'; task: string; index: number; as: 'motion'; character: string; music: boolean; takes?: number[] }): Promise<MotionFileResult>;
  import(request: { step: 'start'; task: string; index: number; as: 'outfit'; character: string }): Promise<OutfitImportResult | Refused>;
  /** The files `indices` handed to the dance page together as `drop`. */
  import(request: { step: 'start'; task: string; indices: number[]; as: 'dance' }): Promise<{ ok: true; drop: string } | Refused>;
  /** Makes the user's model `character`, a look too, or the outfit `appearance` of `character` again from what is kept of it, as it was imported; `task`, the page's own, stops it. */
  import(request: { step: 'rebuild'; task: string; character: string; appearance?: string }): Promise<ModelImportResult>;
  /** Stops a model's conversion and answers once it is gone; false once it installs. */
  import(request: { step: 'cancel'; task: string }): Promise<{ ok: boolean }>;
  /** Uninstalls a package. `forget`: what she remembers and the user's imports for her go too, her memories first; rejects, with the
   *  package kept, when they are not deleted. `more`: `undo` takes it back with the last change. */
  removePackage(id: string, forget?: boolean, more?: boolean): Promise<PackageRemoval>;
  /** The last change to the library while `undo` can take it back: until the next one, `until` (unix seconds) at most. `bytes`: the disk space kept for it. */
  lastChange(): Promise<LibraryChange | null>;
  /** Of the change `id` alone: `nothing_to_undo` once another is the last. */
  undo(id: string): Promise<{ ok: true } | { ok: false; reason: string; detail?: string }>;
  /** What the user added to `id`, each of which the export can leave out; `voice`: her voice is never exported. */
  exportContents(id: string): Promise<{ ok: true; items: ExportItem[] } | { ok: false; reason: string; detail?: string }>;
  /** Writes `id`'s package where the user picks, without the additions `leftOut`. */
  exportPackage(id: string, leftOut: Pick<ExportItem, 'kind' | 'id'>[]): Promise<{ ok: true; file: string } | { ok: false; reason: string; detail?: string }>;
  /** Her library motion `id` (agentd's `/motions/library`) joins `character`'s motion table; `title` names it while it runs. Resolves once the avatar is back with it; `already_imported` when it is there. */
  addHerMotion(character: string, id: string, title: string): Promise<MotionImportResult>;
  /** The user picks the mod folder `appearanceId` was imported from: kept for her next versions, and she gets the outfit if her package lacks it. */
  outfitFolder(character: string, appearanceId: string): Promise<OutfitImportResult>;
  removeOutfit(character: string, appearanceId: string): Promise<OutfitRemoveResult>;
  /** `character` is the one the page shows; another current character answers `{ok: false, reason: 'character_changed'}`, as renameMotion and removeMotion do. */
  listImportedMotions(character: string): Promise<ImportedMotionsResult>;
  /** `id` is 1–64 bytes; `title` is trimmed and must then be 1–64 characters, else the call rejects with `bad_args`. */
  renameMotion(character: string, id: string, title: string): Promise<MotionRenameResult>;
  /** `more`: undo takes it back with the last change. */
  removeMotion(character: string, id: string, more?: boolean): Promise<MotionRemoveResult>;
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
/** `odd`: it failed a check on how she moves. */
type MotionTryResult = { ok: true; id: string; seconds: number; odd: boolean } | { ok: false; reason: string };

/** Main surface only. */
export interface MotionOps {
  /** Generates a clip of the current character from `prompt` (at most MOTION_PROMPT_MAX characters) with the motion model. */
  tryGenerate(prompt: string): Promise<MotionTryResult>;
}

export type MocapCaptureResult =
  | {
      ok: true;
      /** Its id among her motions, where it stays with those she made lately. */
      id: string;
      seconds: number;
    }
  | { ok: false; reason: string };

export interface MocapScreenSource {
  id: string;
  name: string;
  kind: 'screen' | 'window';
  thumbnailDataUrl: string;
}

/** A picture of the followed window and where the body model sees the person's joints in it. */
export interface MocapPicture {
  jpeg: string;
  /** Left and top in fractions of the picture, and 1 where the picture shows the joint; empty without a person. */
  joints: [number, number, number][];
}

type MocapLiveFrameResult =
  | {
      ok: true;
      streamId: string;
      /** Absent between two pictures for the page. */
      picture?: MocapPicture;
      dt: number;
      /** From taking the picture until its pose went to the desktop host. */
      latencyMs: number;
      detected: boolean;
      /** The picture shows the person's legs; she stands where it does not. */
      legs: boolean;
      detectedFace: boolean;
      faceControls: number;
      delivered: boolean;
    }
  | { ok: false; streamId: string; reason: string };

interface MocapLiveStopResult {
  ok: boolean;
  streamId: string;
}

/** Main surface only. */
export interface MocapOps {
  /** Captures full-body, 3D hands and facial motion from a picked video handle via the mocap service. */
  captureVideo(options: { handle: string; maxSeconds: number }): Promise<MocapCaptureResult>;
  /** Lists capturable desktop screens and windows for live real-time imitation. */
  listSources(): Promise<MocapScreenSource[]>;
  /** The newest pose result of the live follow not given yet, else its next one. The follow takes its own pictures and drives
   *  the desktop host by itself, from the first call on; each call sets its options. */
  pushFrame(options: { streamId: string }): Promise<MocapLiveFrameResult>;
  /** Counts a live imitation as running from before its screen capture is asked for, until `stopLive` of the same stream. */
  startLive(options: { streamId: string; sourceId: string }): Promise<MocapLiveStopResult & { reason?: string }>;
  /** Ends the active live imitation stream and releases host pose override. */
  stopLive(options: { streamId: string }): Promise<MocapLiveStopResult>;
}
