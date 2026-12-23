import { getBridge, type ChainSet } from '../../../bridge';
import { AgentdCallError, get } from '../../../bridge/agentd';
import { labelTable } from '../../../features/labelTable';
import i18next from '../../../i18n';
import type { GraphIndex } from './chainPath';

interface GraphUse {
  type: string;
  key?: string;
  group?: string | null;
  active?: boolean;
  name?: string;
  weight?: number;
  posture?: string;
  stance?: string;
  hub?: boolean;
  /** An idle tier's first draw, this many seconds idle (low, high). */
  after_s?: [number, number];
  /** An idle tier's later draws, every this many seconds (low, high). */
  interval_s?: [number, number];
  no_repeat?: number;
}

export interface GraphClip {
  name: string;
  group: string;
  length_s?: number;
  loop?: boolean;
  origin?: 'game' | 'imported' | 'generated';
  uses: GraphUse[];
  stance?: { start?: string; end?: string };
  family?: { start?: string; end?: string };
  blend_in_s?: number;
  /** A held loop's hold in seconds. */
  hold_s?: number;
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
  groups: Array<{ id: string; title: string }>;
  clips: GraphClip[];
  edges: GraphEdge[];
  /** Chain key (its first clip) → its segments in play order. */
  chains: Record<string, GraphSeg[]>;
  poses?: Record<string, GraphPose>;
  /** The installed pack's `<id>@<version>#<overlay revision>`, which a structure proposal names. */
  package_key: string;
  /** The user's edits of the chains, against what the pack ships. */
  chain_edits: ChainSet[];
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

/** Whether the desktop plays a chain that `starts` names as it was: she reads the links when she starts and keeps them. */
export async function playsOld(read: () => MotionGraph | Promise<MotionGraph | null>, starts: (g: MotionGraph) => string[]): Promise<boolean> {
  const was = await getBridge().avatar.motionChain.atStart();
  const g = was && (await read());
  if (!g) return false;
  const links = (edits: ChainSet[], clip: string) => JSON.stringify(edits.filter((e) => e.clip === clip));
  return starts(g).some((k) => g.chains[k]?.some((s) => links(was, s.clip) !== links(g.chain_edits, s.clip)));
}

/** Uses that make a clip part of the base stances: the avatar answers `required` when such a chain is turned off. */
const REQUIRED_USES = new Set(['base', 'bridge', 'binding']);

export const isRequired = (ix: GraphIndex, chain: string) => !!ix.clips.get(chain)?.uses.some((u) => REQUIRED_USES.has(u.type));

const GROUP: Record<string, string> = labelTable(
  [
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
  ] as const,
  (id) => i18next.t(`motions:graph.groupName.${id}`),
);

export const groupName = (g: MotionGraph, id: string) => GROUP[id] ?? g.groups.find((x) => x.id === id)?.title ?? id;

export const shortName = (clip: string) => clip.replace(/^(SourceUI_)?A_(actor|monster|clip)_[a-z0-9]+_/, '');

export function clipName(ix: GraphIndex, clip: string): string {
  return ix.clips.get(clip)?.uses.find((u) => u.type === 'action' && u.name)?.name ?? shortName(clip);
}
