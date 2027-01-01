import { BLEND_MAX } from './chainEdit';
import type { ChainPath, GraphIndex } from './chainPath';
import { DEFAULT_CROSSFADE_S, type GraphSeg, type MotionGraph } from './graph';
import { chainJoints, type Junction } from './joints';
import { segTime } from './timing';

/** One stretch of what she plays for a chain, in seconds from the start. */
export interface Block {
  id: string;
  at: number;
  time: number;
  /** How often the clip plays: a held loop ends with the round its hold runs out in. */
  cycles: number;
  /** null for the stance she waits in before and after the chain. */
  seg: GraphSeg | null;
  role: string | null;
  blend: number;
  gap: number | null;
  /** The pack gives no length: a second is counted for it. */
  unknown: boolean;
  clip: string;
}

/** Most clips of one `avatar.preview.sequence`. */
const SEQUENCE_MAX = 32;

/** The id of the block of a chain's segment `index`. */
export const segBlock = (index: number) => `seg/${index}`;

/** What she plays for `chain`, from the stance she enters it from to the one she goes back to. `blends`: clip → the user's blend
 *  into it in seconds, which wins over the pack's for a clip that is not the game's. */
export function chainBlocks(g: MotionGraph, ix: GraphIndex, chain: string, blends: Record<string, number>): { blocks: Block[]; total: number; entry: Junction | undefined; back: ChainPath['back'][number] | undefined } {
  const { path, back, junctions: js } = chainJoints(g, ix, chain);
  const entry = js.find((j) => j.where === 'entry');
  const exit = js.find((j) => j.where === 'exit');
  const inner = js.filter((j) => j.where === 'inner');
  const blendOf = (b?: number | null) => b ?? g.crossfade_s ?? DEFAULT_CROSSFADE_S;
  const blocks: Block[] = [];
  let clock = 0;
  if (entry) {
    // The stage plays the stance she enters from once, whole, before the chain.
    const lead = ix.clips.get(entry.from)?.length_s ?? blendOf(entry.blend);
    blocks.push({ id: 'in', at: 0, time: lead, cycles: 1, seg: null, role: null, blend: 0, gap: null, unknown: false, clip: entry.from });
    clock = lead;
  }
  path.segs.forEach(({ seg, role }, i) => {
    const j = i === 0 ? entry : inner[i - 1];
    const unknown = seg.length_s == null && !(seg.loop && seg.hold_range_s);
    // agentd's _hold_length allows the same slack.
    const cycles = seg.loop && seg.hold_range_s && seg.length_s ? Math.max(1, Math.ceil((segTime(seg) - 1e-4) / seg.length_s)) : 1;
    const time = unknown ? 1 : seg.length_s ? cycles * seg.length_s : segTime(seg);
    const pack = i === 0 ? j?.blend : (seg.blend_in_s ?? j?.blend);
    const own = (ix.clips.get(seg.clip)?.origin ?? 'game') !== 'game';
    blocks.push({ id: segBlock(i), at: clock, time, cycles, seg, role, blend: blendOf((own ? blends[seg.clip] : null) ?? pack), gap: j?.gap ?? null, unknown, clip: seg.clip });
    clock += time;
  });
  if (back?.via) {
    const length = ix.clips.get(back.via)?.length_s;
    blocks.push({ id: 'via', at: clock, time: length ?? 1, cycles: 1, seg: null, role: null, blend: blendOf(exit?.blend), gap: exit?.gap ?? null, unknown: length == null, clip: back.via });
    clock += length ?? 1;
  }
  if (back) {
    const into = back.via ? ix.edges.get(`${back.via}>${back.base.clip}`) : null;
    const blend = blendOf(back.via ? into?.blend_s : exit?.blend);
    blocks.push({ id: 'out', at: clock, time: blend, cycles: 1, seg: null, role: null, blend, gap: (back.via ? into?.gap : exit?.gap) ?? null, unknown: false, clip: back.base.clip });
    clock += blend;
  }
  return { blocks, total: clock, entry, back };
}

/** `blocks` as the stage plays them one after the other (`sequence` for `avatar.preview.sequence`), in `time` seconds. A hold of more
 *  rounds than the stage takes clips is cut short there: `at` is where in `blocks` she is, `s` seconds after the stage began. */
export function stageRun(blocks: Block[]) {
  let spare = Math.max(0, SEQUENCE_MAX - blocks.length);
  const plays = blocks.slice(0, SEQUENCE_MAX).map((b) => {
    const rounds = Math.min(b.cycles, 1 + spare);
    spare -= rounds - 1;
    return { b, rounds, round: b.time / b.cycles };
  });
  const clips = plays.flatMap(({ b, rounds }) => Array<string>(rounds).fill(b.clip));
  // A clip ends the blend under way: each round shorter than the blend into the loop goes on with what is left of it.
  const blends = plays.flatMap(({ b, rounds, round }, k) => Array.from({ length: rounds }, (_, i) => (k ? Math.max(0, Math.min(BLEND_MAX, b.blend) - i * round) : 0)));
  const at = (s: number) => {
    let left = s;
    for (const { b, rounds, round } of plays) {
      if (left < rounds * round) return b.at + (left * b.cycles) / rounds;
      left -= rounds * round;
    }
    const last = blocks.at(-1)!;
    return last.at + last.time;
  };
  return { sequence: { clips, blend_s: blends.slice(1) }, time: plays.reduce((sum, p) => sum + p.rounds * p.round, 0), at };
}
