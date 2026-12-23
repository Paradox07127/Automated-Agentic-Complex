import type { Ops, OpsContext } from './context.ts';

export function componentsOps(ctx: OpsContext): Ops {
  return { 'components.list': () => ctx.components() };
}
