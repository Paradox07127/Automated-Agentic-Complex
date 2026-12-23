// The fake bridge's motion settings: one override set per character, as native keeps them in config.json `motion_overrides`.
import { MOTION_GRAPH } from '../../mock/motionGraph';
import type { GraphSeg, MotionGraph } from '../../pages/character/graph/graph';
import type { BridgeError, ChainEdit, ChainSet, MotionAvatarOps, MotionChainOps, MotionOverrides } from '../protocol';
import { fakeModSettings } from './modSettings';

const copy = (o: MotionOverrides): MotionOverrides => JSON.parse(JSON.stringify(o)) as MotionOverrides;
/** Refuses a per-character call meant for a character that is no longer `current()`, as the shell does. */
export const guardCharacter = (current: () => string) => (c: string) => {
  if (c !== current()) throw { code: 'character_changed', detail: `${c} is not the current character` } satisfies BridgeError;
};

/** `avatar.motionChain`: the links and holds of the mock graph's clips, its chains walked from them; it refuses only a clip the graph lacks. */
function fakeMotionChain(): MotionChainOps {
  const graph = MOTION_GRAPH as unknown as Pick<MotionGraph, 'clips' | 'edges' | 'chains' | 'package_key' | 'chain_edits'>;
  const shipped = structuredClone(graph.chains);
  const segs = new Map(Object.values(shipped).flat().map((s) => [s.clip, s]));
  const nexts = new Map(Object.values(shipped).flatMap((c) => c.map((s, i) => [s.clip, c[i + 1]?.clip ?? null] as const)));
  let atStart: ChainSet[] | null = null;
  let version = 0;
  const show = (edits: ChainSet[]) => {
    const last = (clip: string, key: 'next' | 'hold') => edits.findLast((e) => e.clip === clip && e[key] !== undefined)?.[key];
    for (const start of Object.keys(shipped)) {
      const chain: GraphSeg[] = [];
      for (let at: string | null = start; at !== null && !chain.some((s) => s.clip === at); ) {
        const clip = graph.clips.find((c) => c.name === at)!;
        const hold = last(at, 'hold') as number | undefined;
        const seg = segs.get(at) ?? { clip: at, length_s: clip.length_s ?? null, loop: !!clip.loop, blend_in_s: clip.blend_in_s ?? null };
        chain.push(hold == null ? seg : { ...seg, hold_range_s: [hold, hold] });
        const next = last(at, 'next') as string | null | undefined;
        at = next === undefined ? (nexts.get(at) ?? null) : next;
      }
      graph.chains[start] = chain;
      const end = chain.at(-1)!.clip;
      // agentd measures the way back; the mock goes back to the first stance.
      if (!graph.edges.some((x) => x.from === end)) graph.edges.push({ from: end, to: graph.clips[0]!.name, kind: 'end', gap: null, blend_s: 0.25 });
    }
    graph.chain_edits = edits;
  };
  return {
    atStart: async () => atStart,
    apply: async (p) => {
      const before = graph.chain_edits;
      const restoring = p.edits[0]!.op === 'restore';
      const edits = p.edits.slice(Number(restoring)) as ChainEdit[];
      const unknown = edits.findIndex((e) => !graph.clips.some((c) => c.name === e.clip));
      if (unknown >= 0) throw { code: 'chain_refused', detail: JSON.stringify([{ edit: unknown, reason: `unknown_clip:${edits[unknown]!.clip}` }]) } satisfies BridgeError;
      if (restoring) show([]);
      for (const e of edits) {
        if (e.op === 'set') show([...graph.chain_edits, e]);
        else {
          const clips = graph.chains[e.chain]!.map((s) => s.clip);
          const next = clips[e.op === 'replace' ? e.index + 1 : e.index] ?? null;
          show([...graph.chain_edits, { op: 'set', clip: clips[e.index - 1]!, next: e.clip }, { op: 'set', clip: e.clip, next }]);
        }
      }
      atStart ??= before;
      version += 1;
      graph.package_key = `${p.package_key.split('#')[0]}#${version}`;
      return { before, after: graph.chain_edits };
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
