// Pipeline flow model: node layout, the path a turn takes, and last-hour counts from /trace/turns and /trace/decisions.
import type { Turn } from '../../domain';
import { isoToMs } from '../../domain/units';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';
import type { WireTraceEvent } from './wire';

export type NodeId = 'obs' | 'interp' | 'input' | 'ctx' | 'judge' | 'model' | 'line' | 'tts' | 'play' | 'motion' | 'hook' | 'sess' | 'appr' | 'memx';
export type NodeState = 'ok' | 'att' | 'fail' | 'idle';

export interface NodeStat {
  count: number;
  /** Median time spent in the node; null while no source reports it. */
  p50: number | null;
  fail: number;
}

export interface FlowNode {
  id: NodeId;
  label: string;
  xi: number;
  yi: number;
  stat: NodeStat | null;
  state: NodeState;
  /** Second line when there is no stat (the hook node reads the hook block). */
  sub?: string;
  /** The memory pipeline station this node opens; such a node keeps no count of its own. */
  station?: 'obs' | 'interp' | 'mem';
}

export interface FlowEdge {
  from: NodeId;
  to: NodeId;
  n?: number;
}

export const COLS = 8;
/** The lanes top down: id and the small English mark under its name. */
export const LANES: ReadonlyArray<['side' | 'main' | 'hook', string]> = [
  ['side', 'SIDE'],
  ['main', 'MAIN'],
  ['hook', 'HOOK'],
];
export const laneName = (id: 'side' | 'main' | 'hook'): string => i18next.t(`diag:flow.lane.${id}`);

/** server.py PHASES drawn as one production line; the side lanes are the memory pipeline's stations and the coding-tool hooks. */
const NODE_DEF: ReadonlyArray<[NodeId, number, number]> = [
  ['obs', 0, 0],
  ['interp', 1, 0],
  ['input', 0, 1],
  ['ctx', 1, 1],
  ['judge', 2, 1],
  ['model', 3, 1],
  ['line', 4, 1],
  ['tts', 5, 1],
  ['play', 6, 1],
  ['motion', 7, 1],
  ['hook', 0, 2],
  ['sess', 1, 2],
  ['appr', 2, 2],
  ['memx', 4, 2],
];

/** Nodes whose numbers live on the 记忆管线 page. */
const STATION: Partial<Record<NodeId, 'obs' | 'interp' | 'mem'>> = { obs: 'obs', interp: 'interp', memx: 'mem' };

const EDGE_DEF: ReadonlyArray<[NodeId, NodeId]> = [
  ['obs', 'interp'],
  ['interp', 'ctx'],
  ['input', 'ctx'],
  ['ctx', 'judge'],
  ['judge', 'model'],
  ['model', 'line'],
  ['line', 'tts'],
  ['tts', 'play'],
  ['play', 'motion'],
  ['line', 'memx'],
  ['hook', 'sess'],
  ['sess', 'appr'],
];

export const STATE_TEXT: Record<NodeState, string> = labelTable(['ok', 'att', 'fail', 'idle'] as const, (id) =>
  id === 'idle' ? i18next.t('common:status.idle') : i18next.t(`diag:flow.state.${id}`),
);
export const hookTip = (): string => i18next.t('diag:flow.hookTip');

const MAIN: NodeId[] = ['input', 'ctx', 'judge', 'model', 'line', 'tts', 'play', 'motion'];
/** input.received sources that start from an observation rather than the user. */
const PROACTIVE = new Set(['proactive', 'announce', 'ritual', 'tap']);

/** The nodes a turn walks: proactive turns enter from the observation lane; a skip stops at the judge, a failure where it failed,
 *  a turn agentd saw no speech in (text_generated, or a background run, which has no speech lane) at the line. */
function pathOf(t: Turn, failAt: NodeId | null = null): NodeId[] {
  let p: NodeId[] = PROACTIVE.has(t.source) ? ['obs', 'interp', ...MAIN.slice(1)] : [...MAIN];
  const cut = (id: NodeId) => {
    const i = p.indexOf(id);
    if (i >= 0) p = p.slice(0, i + 1);
  };
  if (t.result === 'skipped') cut('judge');
  // A user's look turn fails on the observation lane, off its own path.
  else if (t.result === 'failed' && failAt && !p.includes(failAt)) p = [p[0]!, failAt];
  else if (t.result === 'failed') cut(failAt ?? 'model');
  else if (t.result === 'interrupted') cut('play');
  else if (t.result === 'running' || t.result === 'unknown') cut('model');
  else if (t.trace_result === 'text_generated' || t.source === 'background') cut('line');
  return p;
}

/** trace_format.py kinds → the node they belong to. */
const KIND_NODE: Readonly<Record<string, NodeId>> = {
  'input.received': 'input',
  'observation.requested': 'obs',
  'observation.settled': 'obs',
  'context.assembled': 'ctx',
  'gate.decided': 'judge',
  'judge.decided': 'judge',
  'egress.checked': 'model',
  'model.started': 'model',
  'model.first_token': 'model',
  'model.finished': 'model',
  'tool.started': 'model',
  'tool.settled': 'model',
  'line.parsed': 'line',
  'speech.requested': 'tts',
  'speech.first_audio': 'tts',
  'speech.finished': 'tts',
  'playback.started': 'play',
  'playback.ended': 'play',
  'playback.interrupted': 'play',
  'motion.started': 'motion',
  'motion.ended': 'motion',
  'behavior.dispatched': 'motion',
  'behavior.receipt': 'motion',
};
export const nodeOfKind = (kind: string): NodeId | null => KIND_NODE[kind] ?? null;

interface FlowInput {
  turns: readonly Turn[];
  decisions: readonly WireTraceEvent[];
  since: number;
  /** Failed turns whose events were read: where each one failed. */
  failAt: Readonly<Record<string, NodeId>>;
  /** Failed turns whose events are not read (yet): counted on their entry node only, their failure on none. */
  unplaced?: ReadonlySet<string>;
  /** The voice is unreachable, so the speech node needs attention even without a failed turn. */
  voiceDown: boolean;
  /** Approvals still waiting (waitingApprovals over the same decisions and `since`). */
  approvals: number;
  /** Coding-tool hook line (installed and last event), shown when the node has no count. */
  hookSub: string;
  /** Stats from the hourly aggregate where one exists (mock `full` demo); they replace the computed ones. */
  hourly?: Partial<Record<NodeId, NodeStat>> | null;
  /** /diag/state `stages`: the last hour's median ms of the nodes agentd times. */
  p50?: Partial<Record<NodeId, number>>;
}

/** Approvals opened since `since` and not decided or retired yet, by agentd's `request_id`. */
export function waitingApprovals(decisions: readonly WireTraceEvent[], since: number): number {
  const recent = decisions.filter((e) => isoToMs(e.t_wall) >= since);
  const ended = new Set(recent.filter((e) => e.kind === 'approval.decided' || e.kind === 'approval.retired').map((e) => String(e.attrs.request_id)));
  return recent.filter((e) => e.kind === 'approval.opened' && !ended.has(String(e.attrs.request_id))).length;
}

/** Last-hour nodes and belts; counts come from the turn paths and the decisions. */
export function flowOf(f: FlowInput): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const count = new Map<NodeId, number>();
  const fail = new Map<NodeId, number>();
  const edgeN = new Map<string, number>();
  const add = <K>(m: Map<K, number>, k: K, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
  for (const t of f.turns) {
    if (t.started_at < f.since) continue;
    const unplaced = f.unplaced?.has(t.id) ?? false;
    const p = unplaced ? pathOf(t).slice(0, 1) : pathOf(t, f.failAt[t.id] ?? null);
    p.forEach((id, i) => {
      add(count, id);
      if (i > 0) add(edgeN, `${p[i - 1]}>${id}`);
    });
    if (t.result === 'failed' && !unplaced) add(fail, p[p.length - 1]!);
  }
  const recent = f.decisions.filter((e) => isoToMs(e.t_wall) >= f.since);
  const requests = new Set(recent.filter((e) => e.kind.startsWith('dispatch.')).map((e) => String(e.attrs.request_id ?? e.event_id)));
  const opened = recent.filter((e) => e.kind === 'approval.opened');
  if (requests.size) count.set('sess', requests.size);
  if (opened.length) {
    count.set('appr', opened.length);
    add(edgeN, 'sess>appr', opened.length);
  }
  const nodes = NODE_DEF.map(([id, xi, yi]): FlowNode => {
    const label = i18next.t(`diag:flow.node.${id}`);
    const station = STATION[id];
    if (station) return { id, label, xi, yi, stat: null, state: fail.get(id) ? 'fail' : 'idle', station };
    const h = f.hourly?.[id];
    const n = h?.count ?? count.get(id) ?? 0;
    const stat: NodeStat | null = h ?? (n > 0 ? { count: n, p50: f.p50?.[id] ?? null, fail: fail.get(id) ?? 0 } : null);
    const att = (id === 'tts' && f.voiceDown) || (id === 'appr' && f.approvals > 0);
    const state: NodeState = stat && stat.fail > 0 ? 'fail' : att ? 'att' : stat && stat.count > 0 ? 'ok' : 'idle';
    return { id, label, xi, yi, stat: stat && stat.count > 0 ? stat : null, state, ...(id === 'hook' ? { sub: f.hookSub } : {}) };
  });
  const edges = EDGE_DEF.map(([from, to]): FlowEdge => {
    // What flows into a station is the pipeline page's number.
    const n = STATION[to] ? 0 : f.hourly ? (f.hourly[to]?.count ?? 0) : (edgeN.get(`${from}>${to}`) ?? 0);
    return { from, to, ...(n > 0 ? { n } : {}) };
  });
  return { nodes, edges };
}

/** /diag/state turn.phase → the belt the turn in progress is on. */
const PHASE_EDGE: Readonly<Record<string, [NodeId, NodeId]>> = {
  received: ['input', 'ctx'],
  waiting_observation: ['obs', 'interp'],
  assembling: ['ctx', 'judge'],
  calling_model: ['judge', 'model'],
  streaming: ['model', 'line'],
  synthesizing: ['line', 'tts'],
  playing: ['tts', 'play'],
};
export const liveEdgeOf = (phase: string | null | undefined): [NodeId, NodeId] | null => (phase ? (PHASE_EDGE[phase] ?? null) : null);
