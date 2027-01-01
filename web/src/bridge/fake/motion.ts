// The fake bridge's motion settings: one override set per character, as agentd keeps them.
import { MOTION_GRAPH } from '../../mock/motionGraph';
import type { GraphSeg, MotionGraph } from '../../pages/character/graph/graph';
import type { BridgeError, ChainLinks, MotionAvatarOps, MotionChainOps, MotionOverrides } from '../protocol';
import { fakeModSettings } from './modSettings';

const copy = (o: MotionOverrides): MotionOverrides => JSON.parse(JSON.stringify(o)) as MotionOverrides;
/** Refuses a per-character call meant for a character that is no longer `current()`, as the shell does. */
export const guardCharacter = (current: () => string) => (c: string) => {
  if (c !== current()) throw { code: 'character_changed', detail: `${c} is not the current character` } satisfies BridgeError;
};

/** `avatar.motionChain`: the mock graph's chains walked from the links; it refuses only a clip the graph lacks. */
function fakeMotionChain(mine: (character: string) => void): MotionChainOps {
  const graph = MOTION_GRAPH as unknown as Pick<MotionGraph, 'clips' | 'edges' | 'chains' | 'chain_links'>;
  const shipped = structuredClone(graph.chains);
  const segs = new Map(Object.values(shipped).flat().map((s) => [s.clip, s]));
  const nexts = new Map(Object.values(shipped).flatMap((c) => c.map((s, i) => [s.clip, c[i + 1]?.clip ?? null] as const)));
  const show = (links: ChainLinks) => {
    for (const start of Object.keys(shipped)) {
      const chain: GraphSeg[] = [];
      for (let at: string | null = start; at !== null && !chain.some((s) => s.clip === at); ) {
        const clip = graph.clips.find((c) => c.name === at)!;
        const { next, hold_seconds: hold }: ChainLinks[string] = links[at] ?? {};
        const seg = segs.get(at) ?? { clip: at, length_s: clip.length_s ?? null, loop: !!clip.loop, blend_in_s: clip.blend_in_s ?? null };
        chain.push(hold == null ? seg : { ...seg, hold_range_s: [hold, hold] });
        at = next === undefined ? (nexts.get(at) ?? null) : next;
      }
      graph.chains[start] = chain;
      const end = chain.at(-1)!.clip;
      // agentd measures the way back; the mock goes back to the first stance.
      if (!graph.edges.some((x) => x.from === end)) graph.edges.push({ from: end, to: graph.clips[0]!.name, kind: 'end', gap: null, blend_s: 0.25 });
    }
    graph.chain_links = links;
  };
  return {
    apply: async (p) => {
      mine(p.character);
      const unknown = p.edits.findIndex((e) => !graph.clips.some((c) => c.name === e.clip));
      if (unknown >= 0) throw { code: 'chain_refused', detail: JSON.stringify([{ edit: unknown, reason: `unknown_clip:${p.edits[unknown]!.clip}` }]) } satisfies BridgeError;
      if (p.links) show(p.links);
      for (const e of p.edits) {
        const links = graph.chain_links;
        if (e.op === 'set') show({ ...links, [e.clip]: { ...links[e.clip], hold_seconds: e.hold } });
        else {
          const clips = graph.chains[e.chain]!.map((s) => s.clip);
          const before = clips[e.index - 1]!;
          const next = clips[e.op === 'replace' ? e.index + 1 : e.index] ?? null;
          show({ ...links, [before]: { ...links[before], next: e.clip }, [e.clip]: { ...links[e.clip], next } });
        }
      }
      return graph.chain_links;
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
        return copy(stored[c] ?? { pools: {}, blend_in: {} });
      },
      set: async (c, _packageKey, o) => {
        mine(c);
        stored[character()] = copy(o);
        return { adjusted: [] };
      },
    },
    playChain: async (c) => {
      mine(c);
    },
    motionChain: fakeMotionChain(mine),
    modSettings: fakeModSettings(),
  };
}
