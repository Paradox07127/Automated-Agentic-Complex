// The overlay pages' own state and input; each page is served only its ops.
import type { CameraValue, DanceBarState, DownloadItem } from '../../../protocol/ui-bridge/desktop.mts';
import type { GrantGuideState } from '../../../protocol/ui-bridge/shell.mts';
import type { Region } from './desktop';
import type { Unsubscribe } from './protocol';

// `camera.*`: the 调整镜头 overlay.
export type { CameraValue };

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
}

/** 全身, 近景, 复位, 完成 and leaving without saving; bust takes no `fullBody` or `closeup`. */
export type CameraAction = 'fullBody' | 'closeup' | 'reset' | 'commit' | 'cancel';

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
  act(action: CameraAction): Promise<void>;
}

// `resize.*`: the 调整大小 overlay.
export interface ResizeOverlayState {
  /** Her frame in page points. */
  frame: Region;
  scale: number;
  /** Her standing line's height above the bottom of the visible frame, in page points; below it under 0. */
  ground: number;
  /** The lowest the shell lets that line go at her size. */
  minGround: number;
  /** The largest size, in whole percent, the shell shows her at. */
  maxPercent: number;
}

/** 恢复默认, 完成 and leaving without saving. */
export type ResizeAction = 'restoreDefault' | 'done' | 'cancel';

export interface ResizeOps {
  /** The current state first, then each change. */
  onState(cb: (s: ResizeOverlayState) => void): Unsubscribe;
  /** Her size, kept in 0.5–2 and below what her screen holds. */
  set(scale: number): Promise<void>;
  /** Her standing line's height above the bottom of the visible frame, in page points, kept from `minGround` to a third of the frame. */
  setGround(px: number): Promise<void>;
  act(action: ResizeAction): Promise<void>;
}

// `photo.*`: the 拍照 overlay.
export interface PhotoOverlayState {
  /** Her figure in page points. */
  anchor: Region;
  /** Both her renderer and this app list C3 `capture` (the shutter). */
  capture: boolean;
}

export interface PhotoOps {
  /** The state of this opening first; the next opening sends another. */
  onState(cb: (s: PhotoOverlayState) => void): Unsubscribe;
  /** Saves a PNG of her on a transparent background (C3 `capture`) and resolves with its file name. */
  capture(): Promise<{ file: string }>;
  /** Puts the image of this opening's last capture on the clipboard. */
  copy(): Promise<void>;
  /** Shows this opening's last capture in the file manager. */
  reveal(): Promise<void>;
  /** Hides the overlay. */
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

// `grant.*`: the 拖进系统设置 card's page (macOS), the app to drag into a System Settings privacy list or choose under its +.
export interface GrantOps {
  /** This guide's state, again at each change. */
  onState(cb: (s: GrantGuideState) => void): Unsubscribe;
  /** Starts the system's drag of the app; call it from the icon's `dragstart`. */
  drag(): Promise<void>;
  /** Flies the card back and ends the guide. */
  close(): Promise<void>;
}
