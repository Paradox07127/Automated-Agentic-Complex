// The streams a page subscribes to: agentd's `/feed` and `/diag/stream`, the watch ops (the shim's `on<Name>`), and the routes the
// shell sends the page.
import { opsOfKind } from '../../../../../protocol/ui-bridge/ops.mts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { EventSource, PageSession } from '../../common/page.ts';
import type { PageOps, OpsContext } from './context.ts';

const WATCHES = opsOfKind('watch');

/** The shim's subscription id; invalid_args otherwise. */
export function subscriptionId(id: unknown): number {
  if (!Number.isInteger(id)) throw new BridgeFailure('invalid_args', 'subscription id');
  return id as number;
}

/** Subscribes the page to `source` under `stream`: a watch op's name, or `feed` or `diag`. */
export function watch(stream: string, source: EventSource): (args: unknown[], page: PageSession) => null {
  return ([id], page) => {
    page.subscribe(page.generation, stream, subscriptionId(id), source);
    return null;
  };
}

/** `<name>.subscribe` and `<name>.unsubscribe`; without a source neither is implemented. */
const stream = (name: string, source: EventSource | null): PageOps => source === null ? {} : {
  [`${name}.subscribe`]: watch(name, source),
  [`${name}.unsubscribe`]: ([id]: unknown[], page: PageSession) => {
    page.unsubscribe(page.generation, name, subscriptionId(id));
    return null;
  },
};

export function eventsOps(ctx: OpsContext): PageOps {
  return {
    ...stream('feed', ctx.feedSource),
    ...stream('diag', ctx.diag),
    'window.onRoute': ([id], page) => {
      page.onRoute(page.generation, subscriptionId(id));
      return null;
    },
    'events.unsubscribe': ([id], page) => {
      const n = subscriptionId(id);
      for (const op of WATCHES) page.unsubscribe(page.generation, op, n);
      page.offRoute(page.generation, n);
      return null;
    },
  };
}
