// `resize.*`: the 调整大小 overlay page's state and input; only that page is served.
import type { Region } from './desktop';
import type { Unsubscribe } from './protocol';

export interface ResizeOverlayState {
  /** Her frame in page points. */
  frame: Region;
  scale: number;
  /** Her standing line's height above the bottom of the visible frame, in page points; below it under 0. */
  ground: number;
  /** The fullscreen viewport; only it has a floor, so only it shows 地面高度. */
  fullscreen: boolean;
  /** The largest size, in whole percent, the viewport shows her at. */
  maxPercent: number;
}

/** 恢复默认, 完成 and leaving without saving. */
export type ResizeAction = 'restoreDefault' | 'done' | 'cancel';

export interface ResizeOps {
  /** The current state first, then each change. */
  onState(cb: (s: ResizeOverlayState) => void): Unsubscribe;
  /** Her size, kept in 0.5–2 and below what her screen holds. */
  set(scale: number): Promise<void>;
  /** Her standing line's height above the bottom of the visible frame, in page points, kept within a third of it either way. */
  setGround(px: number): Promise<void>;
  act(action: ResizeAction): Promise<void>;
}
