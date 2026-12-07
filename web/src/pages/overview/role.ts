import { isoToMs, type WireDiagState } from '../../domain';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';

/** The role band's live line, from /diag/state: what she looks at, what her body does, what observation reads. */
export interface RoleNow {
  /** Foreground app she reads. */
  app: string | null;
  /** Body behavior in words: 坐着, 走动 … */
  doing: string | null;
  /** Observation sources switched on, in words. */
  sources: string[];
  /** Last observation that came back. */
  last_at: number | null;
}

/** spatial.py TICK_TYPES and character_state.py DOING keys. */
const DOING: Readonly<Record<string, string>> = labelTable(
  ['idle', 'observe', 'short_walk', 'sit', 'sitting', 'hold_window_edge', 'climb_window_top', 'relax', 'think', 'wait', 'sleep'] as const,
  (id) => i18next.t(`overview:role.doing.${id}`),
);

const SOURCES = ['window_text', 'screenshots', 'page_text'] as const satisfies ReadonlyArray<keyof WireDiagState['context']['sources']>;

export function roleOf(d: Pick<WireDiagState, 'context' | 'behavior' | 'observation' | 'body'>): RoleNow {
  const run = d.behavior?.running?.[0]?.type ?? d.body?.activity ?? null;
  const ok = d.observation?.recent?.find((r) => r.state === 'ready');
  const src = d.context?.sources;
  return {
    app: d.context?.window?.app ?? null,
    doing: run == null ? null : (DOING[run] ?? null),
    sources: src ? SOURCES.filter((k) => src[k] === 'connected').map((k) => i18next.t(`overview:role.source.${k}`)) : [],
    last_at: ok ? isoToMs(ok.at) : null,
  };
}
