// A chain's joints and their problems, and the clips of any group close enough to follow it.
import type { ChainEdit } from '../../../bridge';
import i18next from '../../../i18n';
import { poseGap, proposedSegs, withJoints } from './chainEdit';
import { chainPath, type ChainPath, type GraphIndex } from './chainPath';
import type { GraphSeg, MotionGraph } from './graph';

const MATCH_CM = 8;
const HARD_CM = 40;
const CAP = 12;

/** The flags' words, in the display language. */
export const hardText = () => i18next.t('motions:joints.hard');
export const postureBreaksText = () => i18next.t('motions:joints.postureBreaks');

export interface Junction {
  from: string;
  to: string;
  gap: number | null;
  blend: number | null;
  flags: string[];
  where: 'entry' | 'inner' | 'exit';
}

const SIT = new Set(['sit', 'floor', 'lie']);
const posture = (s: string | undefined) => (s == null ? null : SIT.has(s) ? 'sit' : 'stand');

/** Where the proposed chain `path` comes to rest: its own return, else the pack chain's when its new last clip has none. */
const backOf = (ix: GraphIndex, path: ChainPath, packSegs: GraphSeg[]): ChainPath['back'][number] | undefined =>
  path.back[0] ?? chainPath(ix, path.key, packSegs).back[0];

/** The chain under the proposal laid out, where it rests, and its joints: in from the stance the chain is entered from, between
 *  segments, and out to where it rests. */
export function chainJoints(g: MotionGraph, ix: GraphIndex, key: string, edits: ChainEdit[]): { path: ChainPath; back: ChainPath['back'][number] | undefined; junctions: Junction[] } {
  const segs = proposedSegs(g, ix, key, edits);
  const path = chainPath(withJoints(g, ix, segs.map((s) => s.clip)), key, segs);
  const own = chainPath(ix, key, g.chains[key]!);
  const first = path.segs[0]!.seg.clip;
  const last = path.segs[path.segs.length - 1]!.seg.clip;
  const pairs: Array<Omit<Junction, 'flags'>> = [];
  const entry = path.entry[0] ?? own.entry[0];
  if (entry) {
    const kept = path.entry[0] === entry;
    pairs.push({ from: entry.base.clip, to: first, gap: kept ? entry.joint.gap : poseGap(g, ix, entry.base.clip, first), blend: kept ? entry.joint.blend : null, where: 'entry' });
  }
  path.segs.forEach((s, i) => {
    if (i > 0) pairs.push({ from: path.segs[i - 1]!.seg.clip, to: s.seg.clip, gap: s.joint!.gap, blend: s.joint!.blend, where: 'inner' });
  });
  const back = backOf(ix, path, g.chains[key]!);
  if (back) {
    const to = back.via ?? back.base.clip;
    const kept = path.back[0] === back;
    pairs.push({ from: last, to, gap: kept ? back.joint.gap : poseGap(g, ix, last, to), blend: kept ? back.joint.blend : null, where: 'exit' });
  }
  const joints = pairs.map((j) => {
    const flags: string[] = [];
    const a = posture(ix.clips.get(j.from)?.stance?.end);
    const b = posture(ix.clips.get(j.to)?.stance?.start);
    if (a && b && a !== b && ix.edges.get(`${j.from}>${j.to}`)?.kind !== 'seat') flags.push(postureBreaksText());
    if (j.gap != null && j.gap > HARD_CM) flags.push(hardText());
    return { ...j, flags };
  });
  return { path, back, junctions: joints };
}

/** The joints of the chain under the proposal (chainJoints). */
export const junctions = (g: MotionGraph, ix: GraphIndex, key: string, edits: ChainEdit[]): Junction[] => chainJoints(g, ix, key, edits).junctions;

export interface Ghost {
  clip: string;
  gap: number;
  /** The segment it would follow. */
  at: number;
}

/** Clips of any group within MATCH_CM of where the chain is left (its last segment or a loop), by their first frame; nearest first, CAP of them. */
export function ghosts(g: MotionGraph, ix: GraphIndex, clips: string[]): Ghost[] {
  const inChain = new Set(clips);
  const last = clips.length - 1;
  const sources = [last, ...clips.flatMap((c, i) => (ix.clips.get(c)?.loop && i !== last ? [i] : []))];
  const outs: Ghost[] = [];
  for (const c of g.clips) {
    if (inChain.has(c.name) || !g.poses?.[c.name]) continue;
    let best: Ghost | null = null;
    for (const i of sources) {
      const gap = poseGap(g, ix, clips[i]!, c.name);
      if (gap != null && (best == null || gap < best.gap)) best = { clip: c.name, gap, at: i };
    }
    if (best && best.gap <= MATCH_CM) outs.push(best);
  }
  return outs.sort((a, b) => a.gap - b.gap || (a.clip < b.clip ? -1 : 1)).slice(0, CAP);
}
