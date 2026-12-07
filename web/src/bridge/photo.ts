// `photo.*`: the 拍照 overlay page's state and input; only that page is served.
import type { Region } from './desktop';
import type { Unsubscribe } from './protocol';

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
