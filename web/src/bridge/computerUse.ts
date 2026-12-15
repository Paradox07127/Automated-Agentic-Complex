// `computerUse.*`: the scopes the 屏幕识读 and 电脑操作 plug-ins give now, whether she is at work, and 停止.
import type { ComputerUseState, Unsubscribe } from './protocol';

export interface ComputerUseOps {
  state(): Promise<ComputerUseState>;
  stop(): Promise<void>;
  onState(cb: (s: ComputerUseState) => void): Unsubscribe;
}
