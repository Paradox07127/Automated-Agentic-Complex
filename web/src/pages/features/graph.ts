// 功能's canvas as data: each plug-in's section, its node state, the prerequisite wires and any-one joins of protocol/plugins/plugins.json,
// and the default positions 整理 puts back.
import type { CanvasNodeState, CanvasPoint, CanvasTone } from '../../ui/canvas';

export type SectionId = 'chat' | 'tasks' | 'create' | 'external' | 'screen' | 'custom';

/** plugins.json has no category: the section of each built-in plug-in, by id. One left out (the user's own) goes into 'custom'. */
export const SECTION_OF: Readonly<Record<string, Exclude<SectionId, 'custom'>>> = {
  light_ai: 'chat',
  voice: 'chat',
  personal_agent: 'tasks',
  computer_use: 'tasks',
  motion_generation: 'create',
  motion_capture: 'create',
  dance: 'create',
  card_game: 'create',
  harness_bridge: 'external',
  coding_sessions: 'external',
  external_access: 'external',
  screen_reading: 'screen',
  screen_live: 'screen',
  screen_awareness: 'screen',
  daily_brief: 'screen',
};

/** Sections in placing order, each starting in grid column `col`: a later one goes under what the earlier ones fill in its columns. */
export const SECTIONS: ReadonlyArray<{ id: SectionId; col: number; tone?: CanvasTone; dashed?: true }> = [
  { id: 'chat', col: 0, tone: 'accent' },
  { id: 'tasks', col: 1, tone: 'blue' },
  { id: 'create', col: 2, tone: 'orange' },
  { id: 'external', col: 0, tone: 'violet' },
  { id: 'screen', col: 0, tone: 'green' },
  { id: 'custom', col: 2, dashed: true },
];

export interface FeatureItem {
  id: string;
  /** plugins.json `requires`: ids, `a|b` for any one of them. */
  requires: readonly string[];
}

export interface FeatureGraph {
  /** In section order; lock: a prerequisite is off. */
  nodes: Array<{ id: string; section: SectionId; state: CanvasNodeState }>;
  /** One per single prerequisite, lit while it runs. */
  wires: Array<{ from: string; to: string; state: 'lit' | 'off' }>;
  /** One per set of alternatives; a smaller set inside a larger one feeds it as a join. */
  joins: Array<{ id: string; ins: string[]; outs: string[]; dx: number }>;
  sections: Array<{ id: SectionId; members: string[]; lit: number }>;
}

export const NODE = { w: 232, h: 76 };
// Three columns and their frames fit the smallest window's canvas (480 wide beside the details) at the least zoom.
const COL = NODE.w + 100;
const ROW = NODE.h + 12;
/** Under a frame's 14 below and above the next frame's 34 title, 16 between frames. */
const SECTION_GAP = 14 + 16 + 34;

/** The placeholder in 自定义插件 while the user has added none. */
export const CUSTOM_EMPTY = 'custom-empty';

export const sectionOf = (id: string): SectionId => SECTION_OF[id] ?? 'custom';

/** Members of each section: built-ins in the table's order, then the rest in manifest order. */
function grouped(items: readonly FeatureItem[]): Map<SectionId, FeatureItem[]> {
  const order = Object.keys(SECTION_OF);
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  const out = new Map<SectionId, FeatureItem[]>(SECTIONS.map((s) => [s.id, []]));
  for (const it of [...items].sort((a, b) => rank(a.id) - rank(b.id))) out.get(sectionOf(it.id))!.push(it);
  return out;
}

const unmet = (it: FeatureItem, on: (id: string) => boolean) => it.requires.filter((r) => !r.split('|').some(on));

export function featureGraph(items: readonly FeatureItem[], on: (id: string) => boolean): FeatureGraph {
  const ids = new Set(items.map((i) => i.id));
  const state = new Map(items.map((it): [string, CanvasNodeState] => [it.id, unmet(it, on).length ? 'lock' : on(it.id) ? 'lit' : 'off']));
  const lit = (id: string) => state.get(id) === 'lit';
  const by = grouped(items);
  const wires: FeatureGraph['wires'] = [];
  const sets = new Map<string, { alts: string[]; outs: string[] }>();
  for (const it of items) {
    for (const r of it.requires) {
      // An alternative not on the canvas (a developer plug-in outside 开发者模式) is left out of the join.
      const alts = r.split('|').filter((a) => ids.has(a));
      if (alts.length === 1) wires.push({ from: alts[0]!, to: it.id, state: lit(alts[0]!) ? 'lit' : 'off' });
      if (alts.length < 2) continue;
      const key = [...alts].sort().join('+');
      const s = sets.get(key) ?? { alts, outs: [] };
      s.outs.push(it.id);
      sets.set(key, s);
    }
  }
  const smallFirst = [...sets.entries()].sort(([, a], [, b]) => a.alts.length - b.alts.length);
  const joins: FeatureGraph['joins'] = [];
  for (const [key, s] of smallFirst) {
    let ins = s.alts;
    for (const j of joins) {
      const inner = sets.get(j.id.slice('any+'.length))!.alts;
      if (inner.length < s.alts.length && inner.every((a) => ins.includes(a))) ins = [...ins.filter((a) => !inner.includes(a)), j.id];
    }
    // Not `:`, which the canvas reads as a port.
    joins.push({ id: `any+${key}`, ins, outs: s.outs, dx: -30 });
  }
  // A join feeding another sits further left, so the two diamonds do not overlap.
  for (const j of joins) if (joins.some((k) => k.ins.includes(j.id))) j.dx = -62;
  return {
    nodes: SECTIONS.flatMap((s) => by.get(s.id)!.map((it) => ({ id: it.id, section: s.id, state: state.get(it.id)! }))),
    wires,
    joins,
    sections: SECTIONS.map((s) => {
      const members = by.get(s.id)!.map((it) => it.id);
      return { id: s.id, members, lit: members.filter(lit).length };
    }),
  };
}

/**
 * Default positions: each section under what the sections before it fill in its columns; inside it, plug-ins without a prerequisite
 * in its first column, the rest one column right, level with a prerequisite of theirs in the section when that row is free.
 * 自定义插件 with nothing in it holds its placeholder.
 */
export function homeLayout(items: readonly FeatureItem[]): Record<string, CanvasPoint> {
  const by = grouped(items);
  const floor: number[] = [];
  const out: Record<string, CanvasPoint> = {};
  for (const s of SECTIONS) {
    const members = by.get(s.id)!;
    if (members.length === 0 && s.id !== 'custom') continue;
    const base = members.filter((m) => m.requires.length === 0);
    const deps = members.filter((m) => m.requires.length > 0);
    const depCol = s.col + (base.length ? 1 : 0);
    const cols = [s.col, ...(deps.length ? [depCol] : [])];
    const top = Math.max(0, ...cols.map((c) => floor[c] ?? 0));
    const rowOf = new Map<string, number>();
    base.forEach((m, i) => rowOf.set(m.id, i));
    const taken = new Set<number>();
    for (const m of deps) {
      const near = m.requires.flatMap((r) => r.split('|')).map((id) => rowOf.get(id)).find((r) => r != null && !taken.has(r));
      let row = near ?? 0;
      while (near == null && taken.has(row)) row++;
      taken.add(row);
      out[m.id] = { x: depCol * COL, y: top + row * ROW };
    }
    base.forEach((m, i) => (out[m.id] = { x: s.col * COL, y: top + i * ROW }));
    if (members.length === 0) out[CUSTOM_EMPTY] = { x: s.col * COL, y: top };
    const rows = Math.max(1, base.length, taken.size ? Math.max(...taken) + 1 : 0);
    const bottom = top + rows * ROW - 12 + SECTION_GAP;
    for (const c of cols) floor[c] = bottom;
  }
  return out;
}
