// `computerUse.*` over the computer control host (src/main/control/host.ts); not implemented without one.
import type { ControlPermission } from '../../common/computer-control.ts';
import type { EventSource } from '../../common/page.ts';
import type { PageOps, OpsContext } from './context.ts';
import { watch } from './events.ts';

export interface ComputerUseHost {
  readonly computerUse: { granted: ControlPermission[]; active: boolean };
  stopControl(): Promise<void>;
  readonly events: EventSource;
}

export function computerUseOps({ computerUse: host }: OpsContext): PageOps {
  if (!host) return {};
  return {
    'computerUse.state': () => host.computerUse,
    'computerUse.stop': () => {
      void host.stopControl();
      return null;
    },
    'computerUse.onState': watch('computerUse.onState', host.events),
  };
}
