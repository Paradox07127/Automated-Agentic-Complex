// `guide.*`: the page tours the user finished or skipped, stored as `guide_seen` in config.json (with the shell's
// `live_consent_displays` and `live_consent_*` of each account, the accepted first-start notices of 协作).
import { BridgeFailure } from '../../common/bridge.ts';
import type { PageOps, OpsContext } from './context.ts';
import { configStore } from '../config-store.ts';

export function seenIn(path: string): string[] {
  const v = configStore.readStrict(path).guide_seen;
  return Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : [];
}

/** Adds `id` to `guide_seen` once; the seen list. */
export function markSeen(path: string, id: string): string[] {
  const seen = [...new Set([...seenIn(path), id])];
  configStore.update(path, (doc) => ({ ...doc, guide_seen: seen }));
  return seen;
}

export function guideOps(ctx: OpsContext): PageOps {
  const path = ctx.config.path;
  return {
    'guide.state': () => ({ seen: seenIn(path) }),
    'guide.mark': ([id]) => {
      if (typeof id !== 'string' || id === '') throw new BridgeFailure('invalid_args', 'guide id');
      return { seen: markSeen(path, id) };
    },
  };
}
