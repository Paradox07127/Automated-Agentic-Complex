// `mmd.*` types: the MMD library every character shares, re-exported by protocol.ts.
import type { DanceLyrics, DanceMark, DanceTrim, FootIk, ImportState, MmdBake, MmdImportPlan, MmdMedia, MmdScan } from '../../../protocol/ui-bridge/motion.mts';
import type { DancesChange, DancesPlay, DancesPlayResult, DancesState, DancesUndo } from '../../../protocol/ui-bridge/dances.mts';
import type { ImportedMotion, Unsubscribe } from './protocol';

/** A dance in the MMD library every character shares; `failed` has dance_tool's code of why it cannot be played, by the character it failed for.
 *  `project` is the song it was imported from and `role` the part of it this dance is; both null for a single VMD. */
export interface MmdEntry {
  id: string;
  title: string;
  durationS: number;
  bgm: { name: string; offsetS: number | null } | null;
  /** What is mixed over `bgm`, from an offset of its own; `volume` 1 is as the file has it. */
  vocal: { name: string; offsetS: number | null; volume: number } | null;
  /** What stands behind her; null for none. */
  stage: { name: string } | null;
  /** What is sung, `offsetS` seconds earlier than its file has it; `shown` is the user's choice. */
  lyrics: { name: string; offsetS: number | null; shown: boolean } | null;
  hasCamera: boolean;
  /** The user's choice for a dance with a camera of its own; true until changed. */
  useCamera: boolean;
  /** Its file has the foot IK off all the way through, as motion capture mostly does. */
  ikOff: boolean;
  footIk: FootIk;
  /** What she dances of it; null for all. */
  trim: DanceTrim | null;
  /** How much of its face she shows, 0–1. */
  faceWeight: number;
  /** In their order in the dance. */
  marks: DanceMark[];
  /** Epoch milliseconds. */
  importedAt: number;
  hasFace: boolean;
  project: string | null;
  role: string | null;
  failed: Record<string, string>;
}

type MmdListResult = { ok: true; entries: MmdEntry[] } | { ok: false; reason: string; detail: string };


/** `token` names the one scan the shell keeps until it is imported, dropped or scanned again; `folder` is the name of the one folder picked, null for files. */
type MmdScanResult = { ok: true; token: string; scan: MmdScan; folder: string | null } | { ok: false; reason: string; detail?: string };


/** The dances imported, those that did not come and why, and how many a stop left out. `scan_gone`: the scan was dropped. */
type MmdImportScanResult = { ok: true; actions: ImportedMotion[]; failed: { title: string; reason: string; detail: string }[]; left: number }
  | { ok: false; reason: string; detail?: string };

/** The pending scan with the picked file in the song's `audio` or `lyrics`, `at` the index of it there. `scan_gone`: the scan was dropped. */
type MmdPickScanFileResult = { ok: true; scan: MmdScan; at: number } | { ok: false; reason: string; detail?: string };

/** The pending scan with the picked stages in the song's `stages`, `stage` the index of the one to choose. `no_stage`: nothing picked is a stage. */
type MmdPickScanStageResult = { ok: true; scan: MmdScan; stage: number } | { ok: false; reason: string; detail?: string };

/** What one dance holds, for the MMD page's timeline and detail. */
export interface MmdDetail {
  id: string;
  /** The body VMD's file name as imported; null when the library entry has none. */
  source: string | null;
  /** On the current character: the morph names that drove her face. */
  face: { mapped: string[]; blinkFromDance: boolean } | null;
  /** Cut times in seconds of the clip, and the narrowest and widest vertical field of view in degrees. */
  camera: { cuts: number[]; fovDeg: [number, number] } | null;
  /** Equal slices of the dance; each value 0–1. mouth: the largest mouth control weight in the slice; face: that of the other controls but the
   *  blink; loudness: the RMS of what is heard in the slice over the loudest slice. null without a face clip / without music. */
  lanes: { mouth: number[] | null; face: number[] | null; loudness: number[] | null };
  lyrics: DanceLyrics | null;
}

/** `unknown_action`: no such dance; else why it cannot be made for her. */
type MmdDetailResult = { ok: true; detail: MmdDetail } | { ok: false; reason: string; detail?: string };

type MmdPickMediaResult = { ok: true; file: string; name: string } | { ok: false; reason: string; detail?: string };

type MmdPickStageResult = { ok: true; stages: { file: string; name: string }[] } | { ok: false; reason: string; detail?: string };

type MmdMediaResult = { ok: true; action: ImportedMotion } | { ok: false; reason: string; detail?: string };




/** `character.importState` and `character.onImport`. Main surface only. */
export interface ImportStateOps {
  importState(): Promise<ImportState>;
  onImport(cb: (s: ImportState) => void): Unsubscribe;
}

type MmdChangeResult = { ok: true } | { ok: false; reason: string; detail?: string };

/** The queue on the desktop, 收藏 and the user's lists, the same for every character and every window. */
export interface DancesOps {
  get(): Promise<DancesState>;
  /** Each change from any window, and each start and end of a dance. */
  onChange(cb: (s: DancesState) => void): Unsubscribe;
  /** Applies one change to what is saved now, whatever the page showed; a dance that plays goes on. Resolves with what takes it back; null when
   *  it changed nothing that undo covers. */
  change(change: DancesChange): Promise<DancesUndo | null>;
  /** Skips the dances the current character cannot play. Starts after the changes asked for before it, and any later stop ends it. */
  play(o?: DancesPlay): Promise<DancesPlayResult>;
  /** The dance before (-1) or after (1) the one playing, whatever `loop` says of the end of one; false for none. */
  skip(by: -1 | 1): Promise<boolean>;
  stop(): Promise<void>;
}

/** Every change is for every character, and none makes her load again. Main surface only, but for `list`. */
export interface MmdOps {
  list(): Promise<MmdListResult>;
  /** The dance `id` on the current character, made for her first when it is not. */
  detail(id: string): Promise<MmdDetailResult>;
  /** Asks for an MMD project and sorts it. With `capabilities.filesOrFolderPicker` one panel takes files and folders and `folder` is
   *  not read; otherwise it opens the folder panel when true, the files panel when false. `drop` (the page's `?drop=`, set by the shell)
   *  sorts the files dropped on her instead, once; a token the shell no longer holds is `cancelled`. `reason`: `cancelled` or
   *  motion_tool's code. */
  scan(o: { folder: boolean } | { drop: string }): Promise<MmdScanResult>;
  /** Imports the plan's bodies; one that fails leaves the rest. The scan is gone afterwards. */
  importScan(plan: MmdImportPlan): Promise<MmdImportScanResult>;
  /** Ends the running `importScan`, which answers with the dances it has taken in. */
  stopImport(): Promise<void>;
  /** Deletes the scan's unpacked files; nothing for another token. */
  dropScan(token: string): Promise<void>;
  /** Asks for music or lyrics anywhere for the song `song` of the scan `token` and adds the file to its `audio` or `lyrics` once; `reason`: `cancelled` or `scan_gone`. */
  pickScanFile(token: string, song: number, kind: 'audio' | 'lyrics'): Promise<MmdPickScanFileResult>;
  /** Asks for a stage anywhere, a PMX file, ZIP or folder (`folder` as in `scan`), for the song `song` of the scan `token`. */
  pickScanStage(token: string, song: number, folder: boolean): Promise<MmdPickScanStageResult>;
  /** Asks for music or lyrics anywhere, for `setMedia`; `file` stands for it there. `reason`: `cancelled`. */
  pickMedia(kind: 'audio' | 'lyrics'): Promise<MmdPickMediaResult>;
  /** `pickScanStage` for `setMedia`: the stages in what was picked, the one to choose first. */
  pickStage(folder: boolean): Promise<MmdPickStageResult>;
  /** Changes the music, the vocal, the stage and the lyrics of the dance `id`, its id kept: other files, or how many seconds of each come before the dance. What
   *  plays it goes on as it is. */
  setMedia(id: string, media: MmdMedia): Promise<MmdMediaResult>;
  rename(id: string, title: string): Promise<{ ok: true; title: string } | { ok: false; reason: string; detail?: string }>;
  remove(id: string): Promise<MmdChangeResult>;
  /** Brings a dance removed in the last 7 days back. */
  restore(id: string): Promise<MmdChangeResult>;
  /** The dances being made that a play or the preview waits for. */
  onBake(cb: (b: MmdBake[]) => void): Unsubscribe;
}
