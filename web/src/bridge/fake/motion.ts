// The fake bridge's motion settings: one override set per character, as native keeps them in config.json `motion_overrides`.
import { MOTION_GRAPH } from '../../mock/motionGraph';
import type { BridgeError, ChainCheck, ChainProposal, MotionAvatarOps, MotionChainOps, MotionOverrides } from '../protocol';
import { fakeModSettings } from './modSettings';

const copy = (o: MotionOverrides): MotionOverrides => JSON.parse(JSON.stringify(o)) as MotionOverrides;
/** Refuses a per-character call meant for a character that is no longer `current()`, as the shell does. */
export const guardCharacter = (current: () => string) => (c: string) => {
  if (c !== current()) throw { code: 'character_changed', detail: `${c} is not the current character` } satisfies BridgeError;
};

/**
 * `avatar.motionChain`: check finds only clips the mock graph lacks and a replace or insert past its chain's end (lengths as the
 * mock graph has them, not as earlier edits leave them); apply always rebuilds.
 */
const fakeMotionChain = (): MotionChainOps => ({
  check: async (p: ChainProposal): Promise<ChainCheck> => {
    const clips = new Set(MOTION_GRAPH.clips.map((c) => c.name));
    const chains: Record<string, unknown[]> = MOTION_GRAPH.chains;
    const problems = p.edits.flatMap((e, edit) => {
      if (e.op === 'restore') return [];
      if (!clips.has(e.clip)) return [{ edit, reason: `unknown_clip:${e.clip}` }];
      if (e.op !== 'replace' && e.op !== 'insert') return [];
      const n = chains[e.chain]?.length ?? 0;
      return e.index > (e.op === 'insert' ? n : n - 1) ? [{ edit, reason: 'bad_index' }] : [];
    });
    const changed = problems.length === 0 ? [...new Set(p.edits.flatMap((e) => ('chain' in e ? [e.chain] : [])))].sort() : [];
    return { ok: problems.length === 0, problems, graph_changes: { chains_added: [], chains_removed: [], chains_changed: changed } };
  },
  apply: async (p) => ({ ok: true, character: p.character, version: '1.2.43' }),
});

/** Takes every entry; `character` is the current character, and a call for another is refused. Notes are stored, not counted, and dropped when empty. */
export function fakeMotion(character: () => string): Omit<MotionAvatarOps, 'preview'> {
  const stored: Record<string, MotionOverrides> = {};
  const mine = guardCharacter(character);
  return {
    motionOverrides: {
      get: async (c) => {
        mine(c);
        return copy(stored[c] ?? { chains: {}, pools: {}, blend_in: {} });
      },
      set: async (c, o) => {
        mine(c);
        const { notes, ...sent } = copy(o);
        stored[character()] = notes && Object.keys(notes).length > 0 ? { ...sent, notes } : sent;
        const applied = { chains: Object.keys(o.chains).length, pools: Object.keys(o.pools).length, blend_in: Object.keys(o.blend_in).length };
        return { applied, adjusted: [] };
      },
    },
    playChain: async (c) => {
      mine(c);
    },
    motionChain: fakeMotionChain(),
    modSettings: fakeModSettings(),
  };
}
