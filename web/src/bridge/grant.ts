// `grant.*`: the 拖进系统设置 card's page (macOS), the app to drag into a System Settings privacy list or choose under its +.
import type { GrantGuideState } from '../../../protocol/ui-bridge/shell.mts';
import type { Unsubscribe } from './protocol';

export type { GrantGuideState } from '../../../protocol/ui-bridge/shell.mts';


export interface GrantOps {
  /** This guide's state, again at each change. */
  onState(cb: (s: GrantGuideState) => void): Unsubscribe;
  /** Starts the system's drag of the app; call it from the icon's `dragstart`. */
  drag(): Promise<void>;
  /** Flies the card back and ends the guide. */
  close(): Promise<void>;
}
