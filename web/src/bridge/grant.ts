// `grant.*`: the 拖进系统设置 card's page (macOS), the app to drag into a System Settings privacy list or choose under its +.
import type { Region } from './desktop';
import type { Unsubscribe } from './protocol';

export interface GrantGuideState {
  /** `wait` for the drop, `granted` shows the success mark, `leave` flies the card back to `from` and fades it. */
  phase: 'wait' | 'granted' | 'leave';
  kind: 'accessibility' | 'screenRecording' | 'inputMonitoring';
  /** True where the list adds the app dropped on it; false (macOS 27.3 on) the app is chosen under the list's +. */
  drop: boolean;
  /** The name and a data URL of the icon of the app the system lists for the grants. */
  app: string;
  icon: string;
  /** System Settings' window in the page. */
  anchor: Region;
  /** The button the card flew from, in the page; null when it is on another display. */
  from: Region | null;
  /** False while another window is in front of System Settings. */
  shown: boolean;
}

export interface GrantOps {
  /** This guide's state, again at each change. */
  onState(cb: (s: GrantGuideState) => void): Unsubscribe;
  /** Starts the system's drag of the app; call it from the icon's `dragstart`. */
  drag(): Promise<void>;
  /** Flies the card back and ends the guide. */
  close(): Promise<void>;
}
