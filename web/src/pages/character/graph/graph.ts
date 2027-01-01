import type { ChainEdit, ChainLinks, MotionPoolEntry } from '../../../bridge';
import { AgentdCallError, get, post } from '../../../bridge/agentd';
import { labelTable } from '../../../features/labelTable';
import i18next from '../../../i18n';
import type { Base, GraphIndex } from './chainPath';

export interface GraphClip {
  name: string;
  group: string;
  length_s?: number;
  loop?: boolean;
  origin?: 'game' | 'imported' | 'generated';
  /** agentd's name for it (motion/editor.py). */
  title: string;
  /** Which part it is of the motion `title` names; null when it is the whole of it. */
  part?: 'start' | 'loop' | 'end' | null;
  /** No switch stops it: she stands on it or passes through it. */
  fixed: boolean;
  stance?: { start?: string; end?: string };
  family?: { start?: string; end?: string };
  blend_in_s?: number;
  /** A held loop's hold in seconds. */
  hold_s?: number;
  /** What she does in it, a sentence of her package; empty when it has none. */
  note: string;
  tags: string[];
  /** She holds, wears or sits on a thing in it. */
  prop: boolean;
}

/** A clip's 17 key-bone points of its first and last frame, aligned, in cm. */
interface GraphPose {
  start: number[][];
  end: number[][];
}

export interface GraphSeg {
  clip: string;
  length_s?: number | null;
  loop?: boolean;
  hold_range_s?: [number, number] | null;
  blend_in_s?: number | null;
}

/** A pool her motions are drawn from. */
export interface GraphPool {
  key: string;
  kind: 'event' | 'tier' | 'mood' | 'activity' | 'intent' | 'speech';
  group: string;
  /** Under which heading the user finds it; null for one nothing asks her for. */
  scene: 'you' | 'talk' | 'work' | 'idle' | null;
  posture: string;
  clips: MotionPoolEntry[];
  /** An idle tier's first draw, this many seconds idle (low, high). */
  after_s?: [number, number];
  /** An idle tier's later draws, every this many seconds (low, high). */
  interval_s?: [number, number];
  no_repeat?: number | null;
  /** The table of `MotionGraph.refusals` that holds for it; only a pool the user can change has one. */
  refusals?: string;
}

/** Why a pool never plays a chain put into it. */
export type PoolRefusal = 'unknown_clip' | 'excluded_family' | 'no_return' | 'stance_mismatch';

export interface GraphEdge {
  from: string;
  to: string;
  kind: string;
  /** Measured key-bone gap in cm; null where a pose could not be measured. */
  gap: number | null;
  blend_s: number | null;
}

export interface MotionGraph {
  character: string;
  /** The pack's default blend in seconds. */
  crossfade_s?: number;
  clips: GraphClip[];
  pools: GraphPool[];
  /** Table → chain key → why the pools of that table never play it. */
  refusals: Record<string, Record<string, PoolRefusal>>;
  bases: Base[];
  /** Bridge clip → the base it ends on. */
  bridges: Record<string, string>;
  edges: GraphEdge[];
  /** Chain key (its first clip) → its segments in play order. */
  chains: Record<string, GraphSeg[]>;
  poses?: Record<string, GraphPose>;
  /** The installed pack's `<id>@<version>#<overlay revision>`, which a structure proposal names. */
  package_key: string;
  /** What the user changed of the pack's chains. */
  chain_links: ChainLinks;
}

/** The blend in seconds of a pack that names no `crossfade_s`. */
export const DEFAULT_CROSSFADE_S = 0.25;

/** GET /characters/:id/motion-graph; null when the installed pack has none (404 motion_graph_missing). */
export async function readGraph(character: string): Promise<MotionGraph | null> {
  try {
    return await get<MotionGraph>(`/characters/${character}/motion-graph`);
  } catch (e) {
    if (e instanceof AgentdCallError && e.code === 'motion_graph_missing') return null;
    throw e;
  }
}

/** The most changes one request asks about (motion-graph-fits-request.json). */
const FITS_MAX = 2048;

/** Which of the changes of her chains, each by itself, agentd would take. */
export async function readFits(g: MotionGraph, edits: ChainEdit[]): Promise<boolean[]> {
  const taken: boolean[] = [];
  for (let i = 0; i < edits.length; i += FITS_MAX)
    taken.push(...(await post<{ taken: boolean[] }>(`/characters/${g.character}/motion-graph/fits`, { package_key: g.package_key, edits: edits.slice(i, i + FITS_MAX) })).taken);
  return taken;
}

/** The parts of the editor, in the order of its list (agentd motion/editor.py GROUPS). */
export const GROUPS = [
  'base',
  'session.thinking',
  'session.tool',
  'session.subagent',
  'session.approval',
  'session.input',
  'session.done',
  'session.error',
  'click',
  'idle',
  'speech',
  'seat',
  'rest',
  'unwired',
] as const;
const GROUP: Record<string, string> = labelTable(GROUPS, (id) => i18next.t(`motions:graph.groupName.${id}`));
export const groupName = (id: string) => GROUP[id] ?? id;

export const shortName = (clip: string) => clip.replace(/^(SourceUI_)?A_(actor|monster|clip)_[a-z0-9]+_/, '');

/** The motion's name alone, for a place that says which part of a chain the clip is. */
export const clipTitle = (ix: GraphIndex, clip: string) => ix.clips.get(clip)?.title ?? shortName(clip);

export function clipName(ix: GraphIndex, clip: string): string {
  const part = ix.clips.get(clip)?.part;
  const name = clipTitle(ix, clip);
  return part ? i18next.t('motions:graph.partOf', { name, part: i18next.t(`motions:path.role.${part}`) }) : name;
}
