// The motion side of the pages' bridge that the pages and the shell both spell out: generation's prompt limit, the import
// formats, the MMD library's scan, plan and bake, and the import running now.

/** `motion.tryGenerate`'s prompt limit in characters: agentd's performer.PROMPT_MAX. */
export const MOTION_PROMPT_MAX = 300;

/** The motion files the import panel offers. No VMD: MMD files are imported on the dance page only. */
export const MOTION_EXTENSIONS = ['bvh', 'glb', 'gltf', 'vrma', 'fbx'];

/** One song of motion_tool mmd-scan: the VMDs with bone keys, with morph keys only, with camera keys, the music, and its choice of
 *  each. Files whose names speak of no song are in each song's lists. `placeFrame` is a `[fN]` stem's N (30 fps). */
export interface MmdSong {
  /** The name of its folder, ZIP or first file. */
  title: string;
  bodies: Array<{ path: string; name: string; label: string; model: string; durationS: number; placeFrame: number | null; hasMorph: boolean }>;
  faces: Array<{ path: string; name: string; durationS: number; morphs: number }>;
  cameras: Array<{ path: string; name: string; durationS: number; placeFrame: number | null }>;
  audio: Array<{ path: string; name: string }>;
  /** Indices into the lists; `bgmStartS` is the body's `placeFrame / 30`. */
  suggested: { body: number; face: number | null; camera: number | null; audio: number | null; bgmStartS: number | null };
}

/** What motion_tool mmd-scan makes of the files, folders and ZIPs picked: at least one song, and the files it left out. */
export interface MmdScan {
  songs: MmdSong[];
  /** `reason`: `not_motion`, `no_keys`, `bad_vmd`, `vmd_incomplete`, `vmd_old`, `bad_zip`, `zip_locked`, `other_archive`, `disk_full`. */
  ignored: Array<{ name: string; reason: string }>;
}

/** What to import of the scan's song `song`: each body as its own dance with its title, the face, camera and music they share (indices,
 *  null for none), the music's offset in seconds (negative: silence before it), and the song's title. */
export interface MmdSongPlan {
  song: number;
  items: Array<{ body: number; title: string }>;
  face: number | null;
  camera: number | null;
  audio: number | null;
  bgmStartS: number | null;
  project: string;
}

export interface MmdImportPlan { token: string; songs: MmdSongPlan[] }

/** `mmd.syncState`, the background bake of the library into `character` after a switch: `character` and `stage` are null
 *  while idle; `total`, `done`, `failed` (dances that did not bake) and `fraction` stay from the last run. */
export interface MmdSyncState {
  running: boolean;
  character: string | null;
  total: number;
  done: number;
  failed: number;
  /** An `ImportStage`; null while idle and on a run that reports only `done`/`total`. */
  stage: string | null;
  /** 0–1. */
  fraction: number;
}

export const MMD_SYNC_IDLE: MmdSyncState = { running: false, character: null, total: 0, done: 0, failed: 0, stage: null, fraction: 0 };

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
