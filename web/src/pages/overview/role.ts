import type { WireDiagState } from '../../domain';
import { doingWord } from '../../features/character/labels';

/** The role band's live line, from /diag/state: what she looks at and what her body does. */
export interface RoleNow {
  /** Foreground app she reads. */
  app: string | null;
  /** Body behavior in words: 坐着待机, 短距离移动 … */
  doing: string | null;
}

export function roleOf(d: Pick<WireDiagState, 'context' | 'behavior' | 'body'>): RoleNow {
  return {
    app: d.context.window?.app ?? null,
    doing: doingWord(d.behavior.running[0]?.type ?? d.body.activity),
  };
}
