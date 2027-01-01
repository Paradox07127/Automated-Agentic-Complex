// The motion side of the pages' bridge that the pages and the shell both spell out: generation's prompt limit, the import
// formats, the play speeds and the player's keys, the length of a name, the MMD library's scan, plan and bake, and the import running now.

import type { DanceView } from './dances.mts';

/** `motion.tryGenerate`'s prompt limit in characters: agentd's performer.PROMPT_MAX. */
export const MOTION_PROMPT_MAX = 300;

/** The motion files the import panel offers. No VMD: MMD files are imported on the dance page only. */
export const MOTION_EXTENSIONS = ['bvh', 'glb', 'gltf', 'vrma', 'fbx'];

/** How much slower and faster a motion plays. */
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 2;

/** The longest title or character name the shell takes, in `letters`. */
export const NAME_MAX = 64;
let segmenter: Intl.Segmenter | undefined;
/** The characters of `s` as a reader counts them. */
export const letters = (s: string): string[] => [...(segmenter ??= new Intl.Segmenter()).segment(s)].map((x) => x.segment);
export const nameOk = (name: string): boolean => {
  const n = letters(name.trim()).length;
  return n >= 1 && n <= NAME_MAX;
};

/** What the user does to the motion that plays, on the desktop or on the page's stage; seconds of the motion. `loop` repeats a part of
 *  it until null; `shift` brings the music so much earlier than it was. */
export type PlayControl = { op: 'pause' } | { op: 'resume' } | { op: 'seek'; at: number } | { op: 'rate'; rate: number }
  | { op: 'loop'; part: [from: number, to: number] | null } | { op: 'shift'; by: number };
/** Of the dance on the desktop: also through its own camera or not, or anew through the one that goes with her, null as at rest. */
export type StageControl = PlayControl | { op: 'camera'; on: boolean } | { op: 'view'; view: DanceView | null };

/** The loudest a dance's vocal is mixed over its music; 1 is as its file has it. */
export const VOCAL_VOLUME_MAX = 4;

/** One line of a dance's lyrics in seconds of its music, `to` null for as long as that lasts; the next may start before it. `rows` stand under each other, an original with its
 *  translation. `words` are the times a row is sung in: from, to and the text. */
export interface LyricLine { from: number; to: number | null; rows: Array<{ text: string; words?: Array<[number, number, string]> }> }

/** The lyrics of a dance: their lines, or an ASS file to draw as it says with the fonts it names, each the name of a file under `dance-lyrics/`. */
export type DanceLyrics = { lines: LyricLine[] } | { script: string; fonts: string[] };

/** One song of motion_tool mmd-scan: the VMDs with bone keys, with morph keys only, with camera keys, the music, the
 *  models a dance can have behind it (`model` in the PMX file, folder or ZIP `path`), and its choice of each. Files whose names speak of no song are in each song's lists. `placeFrame` is a `[fN]` stem's N (30 fps). */
export interface MmdSong {
  /** The name of its folder, ZIP or first file. */
  title: string;
  bodies: Array<{ path: string; name: string; label: string; model: string; durationS: number; placeFrame: number | null; hasMorph: boolean }>;
  faces: Array<{ path: string; name: string; durationS: number; morphs: number }>;
  cameras: Array<{ path: string; name: string; durationS: number; placeFrame: number | null }>;
  audio: Array<{ path: string; name: string }>;
  stages: Array<{ path: string; model: string; name: string }>;
  lyrics: Array<{ path: string; name: string }>;
  /** Indices into the lists; `media` has what goes with each body, whose `bgmStartS` is its `placeFrame / 30`. `vocal` only where `audio` is
   *  an accompaniment without it. */
  suggested: { body: number; media: Array<{ face: number | null; camera: number | null; stage: number | null; audio: number | null; vocal: number | null; lyrics: number | null; bgmStartS: number | null }> };
}

/** What motion_tool mmd-scan makes of the files, folders and ZIPs picked: at least one song, and the files it left out. */
export interface MmdScan {
  songs: MmdSong[];
  /** `reason`: `not_motion`, `not_dancer`, `no_keys`, `light`, `pmd`, `x_file`, `ogg`, `bad_vmd`, `vmd_incomplete`, `vmd_old`, `bad_stage`, `bad_lyrics`, `bad_zip`, `zip_locked`, `other_archive`, `disk_full`. */
  ignored: Array<{ name: string; reason: string }>;
}

/** What to import of the scan's song `song`, and its title: each body as its own dance with its title, its faces (a later one over those
 *  before it), camera, stage and music (indices, null for none), and the music's offset in seconds (negative: silence before it). `vocal` is mixed
 *  over the music, from an offset of its own; `lyrics` are shown with it, `offsetS` seconds earlier than their file has them. */
export interface MmdSongPlan {
  song: number;
  items: Array<{ body: number; title: string; faces: number[]; camera: number | null; stage: number | null; audio: number | null; bgmStartS: number | null;
    vocal: { audio: number; offsetS: number | null; volume: number } | null; lyrics: { file: number; offsetS: number | null } | null }>;
  project: string;
}

export interface MmdImportPlan { token: string; songs: MmdSongPlan[] }

/** What `mmd.setMedia` changes of a dance's music, of the vocal mixed over it, of its stage and of its lyrics: what is left out stays, null takes
 *  it away (the music its vocal too). `file` is a file of `mmd.pickMedia`, a stage's one of `mmd.pickStage`; new lyrics are shown. */
export interface MmdMedia {
  bgm?: { file?: string; offsetS?: number } | null;
  vocal?: { file?: string; offsetS?: number; volume?: number } | null;
  stage?: { file: string } | null;
  lyrics?: { file?: string; offsetS?: number; shown?: boolean } | null;
  /** Whether she is seen through the dance's own camera, also in the play under way. */
  useCamera?: boolean;
  footIk?: FootIk;
  /** What she dances of it, null for all. */
  trim?: DanceTrim | null;
  /** How much of its face she shows, 0–1. */
  faceWeight?: number;
  /** All of them, which take the place of those before. */
  marks?: DanceMark[];
}

/** Seconds of the dance. */
export interface DanceTrim { from: number; to: number }
/** A place in a dance the user marked, `t` seconds into it; `name` may be empty. */
export interface DanceMark { t: number; name: string }
/** The most marks of one dance: dance_tool.MARKS. */
export const MARKS_MAX = 200;

/** How a dance's feet are set: as the IK switches of its file say, or by the leg bones alone. */
export type FootIk = 'file' | 'off';

/** A song being made for the character that the user waits for, as `mmd.onBake` lists them. */
export interface MmdBake {
  id: string;
  /** 0–1. */
  fraction: number;
}

/** A tool's stages (`read` … `publish`), then `reload` while the avatar loads again after the tool exited; the conversion of the user's
 *  own model has `textures`, `motions` and `package` after `read`. */
export type ImportStage = 'read' | 'sample' | 'retarget' | 'compose' | 'write' | 'validate' | 'publish' | 'textures' | 'motions' | 'package'
  | 'reload';

export type ImportKind = 'motion' | 'mmd' | 'outfit' | 'package';

/** `character.importState`: the motion, MMD, outfit or package import running now; `stage` is null before the
 *  tool's first stage and while idle. */
export interface ImportState {
  running: boolean;
  kind: ImportKind | null;
  /** The chosen file's name without its extension, or the chosen folder's name. */
  title: string | null;
  stage: ImportStage | null;
  /** 0–1. */
  fraction: number;
  /** Of an import of several dances: how many, and how many are made. */
  total?: number;
  done?: number;
}

export const IMPORT_IDLE: ImportState = { running: false, kind: null, title: null, stage: null, fraction: 0 };
