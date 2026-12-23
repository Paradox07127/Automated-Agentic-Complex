// `components.list` (app/electron/src/main/ops/components.ts), re-exported by protocol.ts; agentd's own catalog is
// protocol/ui-bridge/components.mts.

/** A component the shell launches with: the app's own copy, or the one agentd installed in the component store. */
export interface ComponentInUse {
  id: string;
  version: string;
  bytes: number;
  source: 'bundle' | 'store';
}

/** Main surface only. */
export interface ComponentsOps {
  /** null outside a packaged app, whose parts are the checkout's. */
  list(): Promise<ComponentInUse[] | null>;
}

/** The mocap service's component: shown on its card under 应用内置, not in 组件. agentd runs it straight from the store. */
export const MOCAP_SERVICE = 'service.mocap';
