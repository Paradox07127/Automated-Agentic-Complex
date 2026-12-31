// The overlay pages' own state and input; each page is served only its ops.
import type { CameraValue, DanceBarState, DownloadItem, PhotoOverlayState, VisitorState, WaterState } from '../../../protocol/ui-bridge/desktop.mts';
import type { GrantGuideState } from '../../../protocol/ui-bridge/shell.mts';
import type { Region } from './desktop';
import type { Unsubscribe } from './protocol';

// `camera.*`: the 调整全身 / 调整半身 overlay.
export type { CameraValue };

/** Her size and where she stands in 全身. */
export interface Standing {
  /** 1 is 100 %, 0.5 at least. */
  scale: number;
  /** Her standing line's height above the bottom of the visible frame, in page points; below it under 0. */
  ground: number;
}

export interface CameraOverlayState {
  /** The receiving area over her, in page points. */
  area: Region;
  value: CameraValue;
  /** 全身, 复位 and 完成 may be clicked. */
  editing: boolean;
  /** 近景 may be clicked: the host reported a close-up zoom; never in bust. */
  closeup: boolean;
  /** config.json `framing`: bust has 视场角 and no 全身 or 近景. */
  framing: 'full' | 'bust';
  /** Null in bust, whose size and height are in `value`. `minGround`: the lowest the shell lets her line go at her size;
   *  `maxPercent`: her largest size, in whole percent. */
  standing: (Standing & { minGround: number; maxPercent: number }) | null;
}

/** 全身, 近景, 复位 (the camera), 恢复默认 (her size and line), 完成, and leaving with everything as it was; bust takes no `fullBody`,
 *  `closeup` or `resetStanding`, and its `reset` is every row's. */
export type CameraAction = 'fullBody' | 'closeup' | 'reset' | 'resetStanding' | 'commit' | 'cancel';

export interface CameraOps {
  /** The current state first, then each change. */
  onState(cb: (s: CameraOverlayState) => void): Unsubscribe;
  /** Pointer travel since the last call over the area, in page points (y down). */
  drag(dx: number, dy: number): Promise<void>;
  endDrag(): Promise<void>;
  /** Points; positive zooms in. */
  scroll(deltaY: number): Promise<void>;
  /** A pinch step, positive zooms in. */
  magnify(magnification: number): Promise<void>;
  /** Puts the given fields live, each kept in its range; a field the framing does not have is ignored. */
  set(v: Partial<CameraValue>): Promise<void>;
  /** Puts her size or her line live, each kept in its limits; not in bust. */
  stand(v: Partial<Standing>): Promise<void>;
  act(action: CameraAction): Promise<void>;
}

// `photo.*`: the 拍照 overlay.
export type { PhotoOverlayState };

export interface PhotoOps {
  /** The state of this opening and each change; the next opening sends another. */
  onState(cb: (s: PhotoOverlayState) => void): Unsubscribe;
  /** She takes one of the state's poses until the page closes; null: she moves by herself. */
  pose(id: string | null): Promise<void>;
  /** Puts a filter on her until the page closes, '' none. */
  filter(id: string): Promise<void>;
  /** Asks for the folder the pictures go to. */
  folder(): Promise<void>;
  /** Saves a PNG of her, with the stage behind her while one is shown, else on a transparent background. `scale`: percent of the pixels she
   *  has on the screen, 100–200; a picture too large for the graphics card comes out smaller. */
  capture(scale: number): Promise<{ file: string; width: number; height: number }>;
  /** Puts the image of this opening's last capture on the clipboard. */
  copy(): Promise<void>;
  /** Shows this opening's last capture in the file manager. */
  reveal(): Promise<void>;
  /** Hides the overlay. */
  close(): Promise<void>;
}

// `water.*`: 滋水's aiming page.
export type { WaterState };

export interface WaterOps {
  /** Her figure and how wet she is first, then each change. */
  onState(cb: (s: WaterState) => void): Unsubscribe;
  /** Where the water goes now, in page points, and the side it comes from; null: none comes out. */
  spray(at: { x: number; y: number; from: 'left' | 'right' } | null): Promise<void>;
  /** Hides the page. */
  close(): Promise<void>;
}

// `dance.*`: the dance player's strip.
export type { DanceBarState };

export interface DanceOps {
  /** The dance that plays first, then each change. */
  onState(cb: (s: DanceBarState) => void): Unsubscribe;
  /** The setting 舞蹈音量, 0–1. */
  setVolume(volume: number): Promise<void>;
}

// `downloads.*`: the downloads window's page.
export type { DownloadItem };

export interface DownloadsOps {
  /** What is listed first, then each change. */
  onList(cb: (items: DownloadItem[]) => void): Unsubscribe;
  cancel(id: string): Promise<void>;
  /** Puts the window away; what still downloads goes on. */
  close(): Promise<void>;
}

// `visitor.*`: the page of the small dragon that looks in.
export interface VisitorOps {
  onState(cb: (s: VisitorState) => void): Unsubscribe;
  /** It has hopped off: the window closes. */
  gone(): Promise<void>;
}

// `grant.*`: the 拖进系统设置 card's page (macOS), the app to drag into a System Settings privacy list or choose under its +.
export interface GrantOps {
  /** This guide's state, again at each change. */
  onState(cb: (s: GrantGuideState) => void): Unsubscribe;
  /** Starts the system's drag of the app; call it from the icon's `dragstart`. */
  drag(): Promise<void>;
  /** Flies the card back and ends the guide. */
  close(): Promise<void>;
}
