import type { MotionPoolEntry } from '../../../bridge';
import i18next from '../../../i18n';
import { labelTable } from '../../../features/labelTable';
import type { CanvasPort, CanvasTone, CanvasWireState } from '../../../ui/canvas';
import { EMOTIONS } from '../BreezeVoice';
import type { Base, ChainPath, GraphIndex } from './chainPath';
import { GROUPS, groupName, type GraphSeg, type MotionGraph } from './graph';
import { chainJoints, type Junction } from './joints';
import type { Pool } from './pools';
import { rangeText } from './timing';

export type GraphRef =
  | { kind: 'trigger'; pool: Pool }
  | { kind: 'base'; base: Base }
  | { kind: 'seg'; chain: string; index: number; count: number; seg: GraphSeg; role: string; brokenIn: boolean }
  /** `index` is where a transition goes in the chain: 0 is before its first segment, which a chain does not take. */
  | { kind: 'gap'; chain: string; junction: Junction; index: number }
  | { kind: 'back'; chain: string; back: ChainPath['back'][number] | null };

export interface GraphNode {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  ports: { in: CanvasPort[]; out: CanvasPort[] };
  ref: GraphRef;
}

export interface GraphWire {
  from: string;
  to: string;
  state: CanvasWireState;
  tone?: CanvasTone | undefined;
  /** The joint's measured gap, on pose wires; undefined on trigger wires. */
  gap?: number | null;
  chain?: string;
  junction?: Junction | undefined;
}

export interface GraphLayout {
  nodes: GraphNode[];
  wires: GraphWire[];
  frames: Array<{ id: string; chain: string; members: string[]; segs: number }>;
}

const SIZE = {
  trigger: { w: 132, h: 50 },
  base: { w: 144, h: 80 },
  seg: { w: 132, h: 72 },
  gap: { w: 132, h: 66 },
  back: { w: 96, h: 22 },
} as const;
const COL = 164;
const ROW = 110;
const TOP = 36;
const X_CHAIN = 176;
/** Room above a stance in the left column, for the wires that leave it upward. */
const BASE_ROOM = 36;
const TRIGGER_ROOM = 14;
/** Extra room before the end of a hard wire, whose slot names the jump. */
const HARD_ROOM = 96;
/** Pose ports sit level on every clip; the trigger port at the middle of a clip's head (GraphNodes). */
const POSE_Y = 44;
const SIGNAL_Y = 15;

const toneOf = (stance: string | undefined): CanvasTone | undefined =>
  stance == null ? undefined : stance === 'sit' ? 'green' : stance === 'floor' || stance === 'lie' ? 'violet' : 'blue';
const STANCE: Record<string, string> = labelTable(['stand', 'sit', 'floor', 'lie', 'boss'] as const, (id) => i18next.t(`motions:loop.stance.${id}`));
export const stanceWord = (s: string | undefined) => (s == null ? '—' : (STANCE[s] ?? s));

const pose = (id: string, stance: string | undefined, y = POSE_Y): CanvasPort => ({ id, y, label: stanceWord(stance), tone: toneOf(stance) });

const WHEN: Record<string, string> = labelTable(['sit', 'floor', 'lie', 'boss'] as const, (id) => i18next.t(`motions:loop.when.${id}`));

/** The event pools agentd draws from (motion/chooser.py), without their posture suffix. */
const EVENTS = [
  'character.debut',
  'character.enter',
  'click.cheek',
  'click.face',
  'click.hand',
  'click.head',
  'click.repeat',
  'click.single',
  'drag.land',
  'drag.lift',
  'look.left',
  'look.right',
  'pat.head',
  'pinch.annoyed',
  'pinch.cheek',
  'present.snap',
  'rest.sleep',
  'session.approval',
  'session.background',
  'session.done',
  'session.error',
  'session.input',
  'session.stale',
  'session.subagent',
  'session.thinking',
  'session.tool',
  'user.greet',
  'user.hover',
] as const;
const EVENT: Record<string, string> = labelTable(EVENTS, (id) => i18next.t(`motions:pool.event.${id}`));

const ACTIVITY: Record<string, string> = labelTable(['relax', 'sleep', 'yawn', 'fidget', 'think', 'wait', 'react', 'guard', 'fly', 'welcome_small', 'welcome_back', 'seat'] as const, (id) =>
  i18next.t(`motions:pool.activity.${id}`),
);
const MOOD: Record<string, string> = labelTable(['mood.low', 'mood.lively'] as const, (id) => i18next.t(`motions:pool.${id}`));
const FEELING: Record<string, string> = labelTable([...EMOTIONS, 'calm'] as const, (id) => i18next.t(`character:breeze.emotion.${id}`));
/** What a pool of her gestures as she speaks is for: `talk.<feeling>`, or `speech.gesture` where the pack has one for all. */
const talkName = (key: string) => (key === 'talk.explain' || key === 'speech.gesture' ? i18next.t('character:breeze.plain') : (FEELING[key.slice(5)] ?? ACTIVITY[key.slice(5)] ?? key));
const INTENTS = ['intent.greet', 'intent.acknowledge', 'intent.explain', 'intent.offer'] as const;
const INTENT: Record<string, string> = labelTable(INTENTS, (id) => i18next.t(`motions:pool.${id}`));
const KIND: Record<string, string> = labelTable(['intent', 'speech'] as const, (id) => i18next.t(`motions:pool.kind.${id}`));
const TIER: Record<string, string> = labelTable(['idle.t1', 'idle.t2', 'idle.t3'] as const, (id) => i18next.t(`motions:graph.tier.${id.slice(6) as '1'}`));
const TIER_OF: Record<string, string> = labelTable(['sit', 'floor', 'lie', 'boss'] as const, (id) => i18next.t(`motions:graph.tierOf.${id}`));

/** What the user calls the occasion `p` is drawn for. */
export function sceneName(p: Pool): string {
  if (p.kind === 'tier') return (p.posture === 'stand' ? TIER[p.key] : TIER_OF[p.posture]) ?? i18next.t('motions:graph.tierName', { n: /\d+$/.exec(p.key)?.[0] ?? '' });
  const base = p.key.split('@')[0]!;
  const name =
    (p.kind === 'event' ? EVENT[base] : p.kind === 'activity' ? ACTIVITY[base] : p.kind === 'mood' ? MOOD[base] : p.kind === 'intent' ? INTENT[base] : talkName(base)) ??
    (base === p.group ? groupName(p.group) : base);
  return p.key.includes('@') ? `${name} │ ${stanceWord(p.posture)}` : name;
}

export const triggerName = (p: Pool): string => (KIND[p.kind] ? `${KIND[p.kind]} ${sceneName(p)}` : sceneName(p));

const MOMENT: Record<string, string> = labelTable(EVENTS, (id) => i18next.t(`motions:scene.when.${id}`));
const MOMENT_MOOD: Record<string, string> = labelTable(['mood.low', 'mood.lively'] as const, (id) => i18next.t(`motions:scene.when.${id}`));
const MOMENT_INTENT: Record<string, string> = labelTable(INTENTS, (id) => i18next.t(`motions:scene.when.${id}`));
const MOMENT_TALK: Record<string, string> = labelTable(['speech.gesture', 'talk.explain', 'talk.think'] as const, (id) => i18next.t(`motions:scene.when.${id === 'talk.think' ? 'think' : 'plain'}`));

/** When she does a motion of `p`, as its occasion tells the user; for an occasion that cannot be changed, that. */
export function sceneLine(p: Pool): string {
  if (p.locked) return p.locked;
  const base = p.key.split('@')[0]!;
  const when =
    p.kind === 'tier'
      ? i18next.t('motions:scene.when.idle', { range: rangeText(p.after_s ?? [0, 0]) })
      : p.kind === 'speech'
        ? (MOMENT_TALK[base] ?? i18next.t('motions:scene.when.talk', { feeling: talkName(base) }))
        : (MOMENT[base] ?? MOMENT_MOOD[base] ?? MOMENT_INTENT[base] ?? sceneName(p));
  return i18next.t('motions:scene.line', { when });
}

/** When a trigger first draws, as its node says it: an idle tier's first draw; an event pool's posture; null when the pack names neither. */
export function triggerWhen(p: Pool): string | null {
  if (p.after_s) return i18next.t('motions:loop.after', { range: rangeText(p.after_s) });
  return WHEN[p.posture] ?? null;
}

export function viewsOf(g: MotionGraph, ix: GraphIndex, pools: Pool[]): Array<{ id: string; title: string }> {
  const used = new Set([...pools.map((p) => p.group), ...Object.keys(g.chains).map((k) => ix.clips.get(k)?.group ?? '')]);
  return GROUPS.filter((id) => used.has(id)).map((id) => ({ id, title: groupName(id) }));
}

function chainsOf(g: MotionGraph, ix: GraphIndex, pools: Pool[], view: string, entriesOf: (p: Pool) => MotionPoolEntry[]): string[] {
  const out: string[] = [];
  const add = (k: string) => {
    if (g.chains[k] && !out.includes(k)) out.push(k);
  };
  for (const p of pools.filter((x) => x.group === view)) for (const e of entriesOf(p)) add(e.clip);
  for (const k of Object.keys(g.chains).sort()) if (ix.clips.get(k)?.group === view) add(k);
  return out;
}

const segPorts = (signal: boolean, start: string | undefined, end: string | undefined) => ({
  in: [...(signal ? [{ id: 's', label: i18next.t('motions:graph.trigger'), y: SIGNAL_Y }] : []), pose('i', start)],
  out: [pose('o', end)],
});

export function layoutView(
  g: MotionGraph,
  ix: GraphIndex,
  pools: Pool[],
  view: string,
  entriesOf: (p: Pool) => MotionPoolEntry[],
): GraphLayout {
  const triggers = pools.filter((p) => p.group === view);
  const chains = chainsOf(g, ix, pools, view, entriesOf);
  const nodes: GraphNode[] = [];
  const wires: GraphWire[] = [];
  const frames: GraphLayout['frames'] = [];
  const baseRow = new Map<string, number>();
  const rowOf = new Map<string, { r: number; first: string }>();
  const stanceOf = (clip: string) => ix.clips.get(clip)?.stance;

  chains.forEach((key, r) => {
    const y = TOP + r * ROW;
    const { path, back, junctions: js } = chainJoints(g, ix, key);
    const entry = js.find((j) => j.where === 'entry');
    const inner = js.filter((j) => j.where === 'inner');
    const exit = js.find((j) => j.where === 'exit');
    let x = X_CHAIN;
    // The end the next wire leaves from, and the pose it carries.
    let tail: string | null = null;
    let tailTone: CanvasTone | undefined;
    // The tail leaves a gap: what comes next is missing a transition.
    let afterGap = false;
    const link = (to: string, j: Junction | undefined) => {
      if (!tail) return;
      const hard = j?.fault === 'hard';
      wires.push({ from: tail, to, state: hard ? 'hard' : 'lit', tone: hard ? undefined : tailTone, gap: j?.gap ?? null, chain: key, junction: j });
    };
    const gap = (j: Junction, index: number) => {
      const id = `gap/${key}/${j.from}/${j.to}`;
      nodes.push({ id, x, y, ...SIZE.gap, ports: { in: [pose('i', stanceOf(j.from)?.end)], out: [pose('o', stanceOf(j.to)?.start)] }, ref: { kind: 'gap', chain: key, junction: j, index } });
      if (tail) wires.push({ from: tail, to: `${id}:i`, state: 'missing', chain: key });
      tail = `${id}:o`;
      tailTone = toneOf(stanceOf(j.to)?.start);
      afterGap = true;
      x += COL;
    };
    const missing = (to: string) => wires.push({ from: tail!, to, state: 'missing', chain: key });

    if (path.entry[0] && entry) {
      const b = path.entry[0].base;
      const id = `base/${b.clip}`;
      if (!baseRow.has(id)) {
        baseRow.set(id, r);
        nodes.push({ id, x: 0, y, ...SIZE.base, ports: { in: [pose('i', stanceOf(b.clip)?.start)], out: [pose('o', stanceOf(b.clip)?.end)] }, ref: { kind: 'base', base: b } });
      }
      tail = `${id}:o`;
      tailTone = toneOf(stanceOf(b.clip)?.end);
    }
    const members: string[] = [];
    const seen = new Map<string, number>();
    path.segs.forEach((s, i) => {
      const j = i === 0 ? entry : inner[i - 1];
      if (j?.fault === 'gap') gap(j, i);
      const n = seen.get(s.seg.clip) ?? 0;
      seen.set(s.seg.clip, n + 1);
      const id = `seg/${key}/${s.seg.clip}/${n}`;
      const st = stanceOf(s.seg.clip);
      if (tail && j?.fault === 'hard') x += HARD_ROOM;
      // A clip of her own played once, entered without a gap, has no third line (GraphNodes): its node is shorter.
      const short = !s.seg.loop && !afterGap && (ix.clips.get(s.seg.clip)?.origin ?? 'game') !== 'game';
      nodes.push({ id, x, y, w: SIZE.seg.w, h: short ? SIZE.seg.h - 8 : SIZE.seg.h, ports: segPorts(i === 0, st?.start, st?.end), ref: { kind: 'seg', chain: key, index: i, count: path.segs.length, seg: s.seg, role: s.role, brokenIn: afterGap } });
      if (afterGap) missing(`${id}:i`);
      else link(`${id}:i`, j);
      tail = `${id}:o`;
      tailTone = toneOf(st?.end);
      afterGap = false;
      members.push(id);
      x += COL;
      if (i === 0) rowOf.set(key, { r, first: id });
    });
    if (exit?.fault === 'gap') gap(exit, path.segs.length);
    const backId = `back/${key}`;
    if (exit?.fault === 'hard') x += HARD_ROOM;
    nodes.push({ id: backId, x, y: y + POSE_Y - SIZE.back.h / 2, ...SIZE.back, ports: { in: [pose('i', stanceOf(back?.base.clip ?? '')?.start, SIZE.back.h / 2)], out: [] }, ref: { kind: 'back', chain: key, back: back ?? null } });
    if (back) {
      if (afterGap) missing(`${backId}:i`);
      else link(`${backId}:i`, exit);
    }
    if (members.length > 1) frames.push({ id: `frame/${key}`, chain: key, members, segs: members.length });
  });

  // The left column, top to bottom by the row each serves: a row's triggers, then the stances first entered there.
  const column: Array<{ row: number; node: GraphNode }> = [];
  triggers.forEach((p) => {
    const id = `trigger/${p.kind}/${p.key}`;
    const firstRow = entriesOf(p).map((e) => rowOf.get(e.clip)).find(Boolean);
    const node: GraphNode = { id, x: 0, y: 0, ...SIZE.trigger, ports: { in: [], out: [{ id: 'o', label: i18next.t('motions:graph.trigger'), y: SIZE.trigger.h / 2 }] }, ref: { kind: 'trigger', pool: p } };
    nodes.push(node);
    column.push({ row: firstRow?.r ?? chains.length, node });
    for (const e of entriesOf(p)) {
      const row = rowOf.get(e.clip);
      if (row) wires.push({ from: `${id}:o`, to: `${row.first}:s`, state: 'off' });
    }
  });
  for (const n of nodes) if (n.ref.kind === 'base') column.push({ row: baseRow.get(n.id)!, node: n });
  const rank = (n: GraphNode) => (n.ref.kind === 'trigger' ? 0 : 1);
  column.sort((a, b) => a.row - b.row || rank(a.node) - rank(b.node));
  let bottom = -Infinity;
  for (const { row, node } of column) {
    const base = node.ref.kind === 'base';
    node.y = Math.max(TOP + row * ROW + (base ? -7 : -6), bottom + (base ? BASE_ROOM : TRIGGER_ROOM));
    bottom = node.y + node.h;
  }
  return { nodes, wires, frames };
}
