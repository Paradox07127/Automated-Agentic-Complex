// The fake bridge's motion settings: one override set per character, as native keeps them in config.json `motion_overrides`.
import { MOTION_GRAPH } from '../../mock/motionGraph';
import type { MotionGraph } from '../../pages/character/graph/graph';
import type { BridgeError, MotionAvatarOps, MotionChainOps, MotionOverrides } from '../protocol';
import { fakeModSettings } from './modSettings';

const copy = (o: MotionOverrides): MotionOverrides => JSON.parse(JSON.stringify(o)) as MotionOverrides;
/** Refuses a per-character call meant for a character that is no longer `current()`, as the shell does. */
export const guardCharacter = (current: () => string) => (c: string) => {
  if (c !== current()) throw { code: 'character_changed', detail: `${c} is not the current character` } satisfies BridgeError;
};

/** `avatar.motionChain`: rewrites the mock graph's chains; it refuses only a clip the graph lacks. */
function fakeMotionChain(): MotionChainOps {
  const graph = MOTION_GRAPH as unknown as Pick<MotionGraph, 'clips' | 'edges' | 'chains' | 'package_key' | 'chains_edited'>;
  const { chains, edges } = structuredClone(graph);
  let version = 0;
  return {
    apply: async (p) => {
      for (const e of p.edits) {
        if (e.op === 'restore') {
          Object.assign(graph, structuredClone({ chains, edges }));
          continue;
        }
        const clip = graph.clips.find((c) => c.name === e.clip);
        if (!clip) throw { code: 'chain_refused', detail: JSON.stringify([{ edit: 0, reason: `unknown_clip:${e.clip}` }]) } satisfies BridgeError;
        if (e.op === 'set') {
          for (const s of Object.values(graph.chains).flat()) if (s.clip === e.clip) s.hold_range_s = [e.hold, e.hold];
          continue;
        }
        const segs = graph.chains[e.chain]!;
        segs.splice(e.index, e.op === 'replace' ? 1 : 0, { clip: clip.name, length_s: clip.length_s ?? null, loop: !!clip.loop, blend_in_s: clip.blend_in_s ?? null });
        const last = segs.at(-1)!.clip;
        // agentd measures the way back; the mock goes back to the first stance.
        if (!graph.edges.some((x) => x.from === last)) graph.edges.push({ from: last, to: graph.clips[0]!.name, kind: 'end', gap: null, blend_s: 0.25 });
      }
      graph.chains_edited = p.edits[0].op !== 'restore';
      version += 1;
      graph.package_key = `${p.package_key.split('#')[0]}#${version}`;
      return { ok: true, character: p.character, version: '1.2.43' };
    },
  };
}

/** Takes every entry; `character` is the current character, and a call for another is refused. */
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
        stored[character()] = copy(o);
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
