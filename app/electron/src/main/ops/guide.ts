// `guide.*`: the page tours the user finished or skipped, stored as `guide_seen` in config.json. 「重新运行首次设置」
// (`app.action('open_onboarding')`) empties it with `clearGuideSeen`, so every tour shows again.
import { BridgeFailure } from '../../common/bridge.ts';
import type { Ops, OpsContext } from './context.ts';
import { readObject, writeObject } from './settings.ts';

function seenIn(path: string): string[] {
  const v = readObject(path).guide_seen;
  return Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : [];
}

function writeSeen(path: string, seen: string[]): void {
  writeObject(path, { ...readObject(path), guide_seen: seen });
}

/** Empties `guide_seen`; a config.json without one is left as it is. */
export function clearGuideSeen(path: string): void {
  if (seenIn(path).length > 0) writeSeen(path, []);
}

export function guideOps(ctx: OpsContext): Ops {
  const path = ctx.config.path;
  return {
    'guide.state': () => ({ seen: seenIn(path) }),
    'guide.mark': ([id]) => {
      if (typeof id !== 'string' || id === '') throw new BridgeFailure('invalid_args', 'guide id');
      const seen = seenIn(path);
      if (seen.includes(id)) return { seen };
      writeSeen(path, [...seen, id]);
      return { seen: [...seen, id] };
    },
    'guide.reset': () => {
      clearGuideSeen(path);
      return { seen: [] };
    },
  };
}
