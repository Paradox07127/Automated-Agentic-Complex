// `camera.*`: the 调整镜头 overlay page's state and input; only that page is served.
import type { Region } from './desktop';
import type { Unsubscribe } from './protocol';

/** The camera of the framing config.json holds: degrees and a zoom of 1 to 4. */
export interface CameraValue {
  yaw: number;
  pitch: number;
  /** Only in full. */
  zoom?: number;
  /** 半身's camera distance in metres, 0.5 to 3; only in bust. */
  distance?: number;
  /** 半身's vertical field of view in degrees, 20 to 60; only in bust. */
  fov?: number;
  /** 半身: her head's height in her box, 0.4 to 0.75 of it; only in bust. */
  head?: number;
  /** 半身: her box's size over 全身's, 0.5 to 2; only in bust. */
  size?: number;
  /** 半身: her box's bottom above her screen's, 0 to 0.7 of the screen's height; only in bust. */
  rise?: number;
  /** 半身: her box laid out on her whole screen, over the taskbar or Dock, instead of its visible part; only in bust. */
  cover?: boolean;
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
