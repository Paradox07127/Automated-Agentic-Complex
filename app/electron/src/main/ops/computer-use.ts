// `computerUse.state`, `computerUse.stop` and `computerUse.onState` over the computer control host (src/main/control/host.ts);
// without a host they answer `not_implemented`.
import { BridgeFailure } from '../../common/bridge.ts';
import type { ControlPermission } from '../../common/computer-control.ts';
import type { EventSource } from '../../common/page.ts';
import type { Ops, OpsContext } from './context.ts';
import { watch } from './events.ts';

export interface ComputerUseHost {
  readonly computerUse: { granted: ControlPermission[]; active: boolean };
  stopControl(): Promise<void>;
  readonly events: EventSource;
}

export function computerUseOps(ctx: OpsContext): Ops {
  const current = (op: string): ComputerUseHost => {
    if (!ctx.computerUse) throw new BridgeFailure('not_implemented', op);
    return ctx.computerUse;
  };
  return {
    'computerUse.state': () => current('computerUse.state').computerUse,
    'computerUse.stop': () => {
      void current('computerUse.stop').stopControl();
      return null;
    },
    'computerUse.onState': (args, page) => watch('computerUse.onState', current('computerUse.onState').events)(args, page),
  };
}
