// The bridge's `avatar` ops: her stats, the desktop play and its transport, and the character page's live preview.
import type { RenderSample } from '../domain/system';
import type { AvatarAction, AvatarDetails, AvatarSwitchReply, PlaylistPlayResult, PlaylistState } from './avatarDetails';
import type { PlayControl } from '../../../protocol/ui-bridge/motion.mts';
import type { MotionAvatarOps, PreviewPosition, PreviewView } from './motionOverrides';
import type { Unsubscribe } from './protocol';

/** Where the desktop play `playAction` started last stands: `tS` of `durationS` seconds into the clip playing now. */
export interface ActionProgress {
  id: string;
  tS: number;
  durationS: number;
  paused: boolean;
  /** How fast it plays, 1 as made. */
  rate: number;
  /** How many seconds earlier its music is than when it began. */
  shiftS: number;
}

/**
 * A rect of the page's viewport in CSS px, and the action to play there (`loop`: over and over); absent plays the current
 * character's idle; `stage` (with `action`) plays its camera and music, silent at 0 s until `control` resumes it.
 */
export type PreviewPlacement = {
  x: number; y: number; w: number; h: number; action?: string; loop?: boolean; request?: number; stage?: boolean;
};

/** The character page's live preview, drawn by the shell over the page; main surface only. */
interface PreviewOps {
  /** Places or moves it and plays `action`; true once the character is drawn there, false where the shell has no live preview. */
  show(at: PreviewPlacement): Promise<boolean>;
  hide(): Promise<void>;
  /** The inspection camera; absent `tilt`, `pan`, `frame` are 0, [0, 0], [0, 0, 1, 1]. The shell keeps it across loads. */
  view(v: PreviewView): Promise<void>;
  /** `{ fraction }` 0–1 while a load builds her anew; null once none does (drawn, failed, replaced). A clip change reports none. */
  onProgress(cb: (p: { fraction: number } | null) => void): Unsubscribe;
  /** Acts on the stage preview; nothing without one, but `rate` also holds for those after it. */
  control(c: PlayControl): Promise<void>;
  /** The stage preview's playhead while it is on screen; null once there is none (another show, hidden, failed). */
  onPosition(cb: (p: PreviewPosition | null) => void): Unsubscribe;
  /** Holds emotion pose `id` (`character.expressions`) on her face over the shown action until null; true once drawn, false before a show. */
  facial(id: string | null): Promise<boolean>;
  /** Plays generated clip `id` (`motion.tryGenerate`) in place of the shown action until the page shows another; true once drawn,
   *  false before a show. */
  playGenerated(id: string): Promise<boolean>;
}

export type AvatarOps = MotionAvatarOps & {
  details(): Promise<AvatarDetails>;
  setVisible(visible: boolean): Promise<void>;
  setScale(scale: number): Promise<void>;
  /** 地面高度 in points, kept within `ground`'s limits in the runtime snapshot, and saved. */
  setGround(ground: number): Promise<void>;
  /** While on, she walks clear of the main window in fullscreen. Main surface only. */
  keepClearOfMain(on: boolean): Promise<void>;
  stopSpeech(): Promise<void>;
  actions(): Promise<AvatarAction[]>;
  /**
   * `speed` is SPEED_MIN–SPEED_MAX. `loop` plays it until `stopAction`, which ends the play this started last, at once when none
   * plays.
   */
  playAction(id: string, speed: number, o?: { loop?: boolean }): Promise<void>;
  stopAction(): Promise<void>;
  /**
   * Acts on that play; `not_implemented` when her renderer does not list `action_transport`, `not_playing` when none plays. A `rate`
   * also holds for the dances after it in the setlist.
   */
  controlAction(c: PlayControl): Promise<void>;
  /** That play as it stands, then each report; null once it ends. Nothing while her renderer reports none. */
  onActionProgress(cb: (p: ActionProgress | null) => void): Unsubscribe;
  /** `character` is the one the page shows; another current character rejects with `character_changed`, as do the calls below that take one. */
  setActionSwitches(character: string, switches: Record<string, boolean>): Promise<AvatarSwitchReply>;
  setAppearance(id: string): Promise<void>;
  /** Shows or hides the weapon some motions put in her hands; main surface only. */
  setWeapon(character: string, shown: boolean): Promise<void>;
  /** Plays the MMD list from item `start` (default 0), skipping the items the current character cannot play; not on onboarding. */
  /** From the item `start`, or with `resume` from the one the last show stopped at; without either from the first, or any when shuffled. */
  playPlaylist(o?: { start?: number } | { resume: true }): Promise<PlaylistPlayResult>;
  stopPlaylist(): Promise<{ ok: true }>;
  playlistState(): Promise<PlaylistState>;
  /** The dance before (-1) or after (1) the one the setlist plays; false for none. The dance player's strip only. */
  skipPlaylist(by: -1 | 1): Promise<boolean>;
  preview: PreviewOps;
  /** The last sample, then each new reading. A lost renderer clears the readings. */
  onStats(cb: (s: RenderSample | null) => void): Unsubscribe;
};
