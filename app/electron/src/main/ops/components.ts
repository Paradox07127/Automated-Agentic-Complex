// `components.list`: the components the shell launches with that the component store can replace, each the app's own
// copy or the store's.
import { STORE_IDS } from '../components.ts';
import type { Ops, OpsContext } from './context.ts';

export function componentsOps(ctx: OpsContext): Ops {
  return {
    'components.list': () => (ctx.components?.() ?? []).filter((c) => STORE_IDS.includes(c.id)).map(({ id, version, bytes, source }) => ({ id, version, bytes, source })),
  };
}
