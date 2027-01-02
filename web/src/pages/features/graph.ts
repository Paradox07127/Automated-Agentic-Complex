// 功能's canvas as data: each feature's state, the wires of `requires`, the pairs of `works_with`, and where 整理 puts each node.
import type { CanvasFramePad, CanvasPoint, CanvasRect, CanvasTone, CanvasWireState } from '../../ui/canvas';

/** The frames round features that go together. */
export const FRAMES: ReadonlyArray<{ id: 'create' | 'chat' | 'sense'; members: readonly string[]; tone: CanvasTone }> = [
  { id: 'create', members: ['motion_generation', 'motion_capture', 'dance', 'card_game', 'water_play'], tone: 'orange' },
  { id: 'chat', members: ['voice'], tone: 'accent' },
  { id: 'sense', members: ['watch_together', 'screen_awareness'], tone: 'green' },
];

export interface FeatureItem {
  id: string;
  /** `requires`: ids, `a|b` for any one of them. */
  requires: readonly string[];
  /** What it does more with, without needing it; each pair stands on one side only. */
  works_with?: readonly string[];
}

/** lit: on; off; warn: on, but it cannot be used; wait: on, but what it requires does not run. */
export type FeatureState = 'lit' | 'off' | 'warn' | 'wait';

export interface FeatureGraph {
  nodes: Array<{ id: string; state: FeatureState; /** wait: the feature to turn on first. */ first: string | null }>;
  /** Drawn in this order: of two on one stretch the better state is on top. */
  wires: Array<{ from: string; to: string; state: CanvasWireState }>;
  /** One per set of alternatives. */
  joins: Array<{ id: string; ins: string[]; outs: string[]; state: CanvasWireState }>;
  links: Array<[string, string]>;
}

const RANK = ['off', 'ready', 'wait', 'lit'];

/** Between a source and what needs it. */
const wireState = (runs: boolean, on: boolean): CanvasWireState => (runs ? (on ? 'lit' : 'ready') : on ? 'wait' : 'off');

/** `requires` less what another of its items already needs: a plug-in that reads the screen needs AI 对话 through 屏幕识读. */
function direct(it: FeatureItem, byId: ReadonlyMap<string, FeatureItem>): string[] {
  const through = it.requires.flatMap((r) => (r.includes('|') ? [] : (byId.get(r)?.requires ?? [])));
  return it.requires.filter((r) => !through.includes(r));
}

/** `warned`: those that are on and cannot be used, and a user's plug-in that is broken. */
export function featureGraph(items: readonly FeatureItem[], on: (id: string) => boolean, warned: ReadonlySet<string>): FeatureGraph {
  const byId = new Map(items.map((i) => [i.id, i]));
  /** What keeps `id` from running: itself while off, else the first thing it needs that is off. */
  const stop = (id: string): string | null => {
    if (!on(id)) return id;
    const lacks = (byId.get(id)?.requires ?? []).find((r) => r.split('|').every((a) => stop(a) !== null));
    return lacks === undefined ? null : stop(lacks.split('|')[0]!);
  };
  const runs = (id: string) => stop(id) === null;
  const wires: FeatureGraph['wires'] = [];
  const sets = new Map<string, { ins: string[]; outs: string[] }>();
  for (const it of items) {
    for (const r of direct(it, byId)) {
      // An alternative not on the canvas (a feature this computer does not have) is left out of the join.
      const alts = r.split('|').filter((a) => byId.has(a));
      if (alts.length === 1) wires.push({ from: alts[0]!, to: it.id, state: wireState(runs(alts[0]!), on(it.id)) });
      if (alts.length < 2) continue;
      const key = [...alts].sort().join('+');
      const s = sets.get(key) ?? { ins: alts, outs: [] };
      s.outs.push(it.id);
      sets.set(key, s);
    }
  }
  const joins = [...sets].map(([key, { ins, outs }]) => {
    // Not `:`, which the canvas reads as a port.
    const id = `any+${key}`, any = ins.some(runs), wanted = outs.some(on);
    // While one of them runs, the others are not waited for.
    for (const a of ins) wires.push({ from: a, to: id, state: any && !runs(a) ? 'off' : wireState(runs(a), wanted) });
    for (const o of outs) wires.push({ from: id, to: o, state: wireState(any, on(o)) });
    return { id, ins, outs, state: wireState(any, wanted) };
  });
  return {
    nodes: items.map(({ id }) => {
      const first = on(id) ? stop(id) : null;
      return { id, first, state: first !== null ? 'wait' : warned.has(id) ? 'warn' : on(id) ? 'lit' : 'off' };
    }),
    wires: wires.sort((a, b) => RANK.indexOf(a.state) - RANK.indexOf(b.state)),
    joins,
    links: items.flatMap((it) => (it.works_with ?? []).filter((o) => byId.has(o)).map((o): [string, string] => [it.id, o])),
  };
}

/** Column and row of each built-in; 语音 lies midway between 实时桌面协作 and AI 对话. A plug-in goes into column 2, level with what it needs. */
const PLACE: Readonly<Record<string, readonly [col: number, row: number]>> = {
  light_ai: [0, 1],
  voice: [0, 2.5],
  screen_live: [0, 4],
  personal_agent: [1, 0],
  external_access: [1, 1],
  screen_reading: [1, 2],
  computer_use: [1, 3],
  watch_together: [1, 4],
  game_dailies: [2, 0],
  garment_pull: [2, 1],
  coding_sessions: [2, 2],
  daily_brief: [2, 3],
  motion_generation: [3, 0],
  motion_capture: [3, 1],
  dance: [3, 2],
  card_game: [3, 3],
  water_play: [3, 4],
  screen_awareness: [2, 4],
};
const LAST = 4, PLUGIN_COL = 2;
const TRUNK = 'light_ai';

type SizeName = 'full' | 'small' | 'mini';
/** Card widths and heights, px: `trunk` is AI 对话's height, `plug` a plug-in's, `brief` and `briefTrunk` those without descriptions; `gap` the most room between two rows, `over` the room above the first frame, `dock` the room for the keys along the bottom. */
const SIZES: Readonly<Record<SizeName, { min: number; max: number; h: number; trunk: number; plug: number; brief: number; briefTrunk: number; pad: number; gap: number; over: number; dock: number; line: number; badge: number }>> = {
  full: { min: 236, max: 300, h: 88, trunk: 112, plug: 100, brief: 64, briefTrunk: 84, pad: 14, gap: 52, over: 20, dock: 62, line: 9, badge: 20 },
  small: { min: 180, max: 210, h: 66, trunk: 78, plug: 92, brief: 54, briefTrunk: 66, pad: 10, gap: 40, over: 16, dock: 62, line: 7.5, badge: 18 },
  mini: { min: 138, max: 168, h: 46, trunk: 56, plug: 46, brief: 46, briefTrunk: 56, pad: 8, gap: 70, over: 6, dock: 54, line: 6.5, badge: 14 },
};
/** Room for a frame's title, and over the last row for its frame's title. */
const HEAD = 36, LAST_ROOM = 42;
/** The least room between two rows. */
const ROW_MIN = 11;
/** What a page `h` high leaves for the pitches between its rows, and whether that is enough for them. */
const spare = (z: (typeof SIZES)[SizeName], h: number) => h - HEAD - z.over - z.h - LAST_ROOM - z.pad - z.dock;
const holds = (size: SizeName, h: number) => spare(SIZES[size], h) >= LAST * (SIZES[size].h + ROW_MIN);

const clamp = (lo: number, v: number, hi: number) => Math.max(lo, Math.min(v, hi));

/** Under this window width the details cover the page: beside them the tree would have less than TREE_MIN. */
const TREE_MIN = 704, SIDE_MIN = 480, SIDE_MAX = 720;
export const covers = (w: number) => w < TREE_MIN + SIDE_MIN;
export const sideWidth = (w: number) => Math.min(clamp(SIDE_MIN, Math.round(w * 0.44), SIDE_MAX), w - TREE_MIN);

/** Four columns of cards in `w`, of the largest size whose rows `h` holds too: each card takes its share within its size's limits, the gutters share the rest up to 390, and what is over centres the tree. */
function columns(w: number, h: number, beside: boolean) {
  const left = beside ? 22 : Math.max(26, Math.round(w * 0.026));
  const room = w - left - (beside ? 32 : left);
  const size: SizeName = room >= 1076 && holds('full', h) ? 'full' : room >= 820 && holds('small', h) ? 'small' : 'mini';
  const card = Math.round(clamp(SIZES[size].min, room * 0.217, SIZES[size].max));
  const rest = room - 4 * card, gutters = Math.min(rest, 390);
  const xs = [left + (rest - gutters) / 2];
  for (const share of [0.5, 0.24, 0.26]) xs.push(xs.at(-1)! + card + gutters * share);
  return { size, card, xs: xs.map(Math.round) };
}

export interface TreeLayout {
  size: SizeName;
  line: number;
  badge: number;
  pad: CanvasFramePad;
  at: Record<string, CanvasRect>;
  /** A column's and a row's pitch: what a moved node's offset is kept in. */
  step: CanvasPoint;
}

/** Where each node goes on a page `box` with `side` px of details beside the tree. The rows follow the whole page, so picking a feature moves none of them. */
export function treeLayout(items: readonly FeatureItem[], box: { w: number; h: number }, side: number, brief: boolean): TreeLayout {
  const byId = new Map(items.map((i) => [i.id, i]));
  const whole = SIZES[columns(box.w, box.h, false).size];
  const room = spare(whole, box.h);
  const pitch = clamp(whole.h + ROW_MIN, room / LAST, whole.h + whole.gap);
  const first = Math.round(HEAD + whole.over + whole.h / 2 + Math.max(0, room - LAST * pitch) / 2);
  const { size, card, xs } = columns(box.w - side, box.h, side > 0);
  const z = SIZES[size], h = brief ? z.brief : z.h, trunk = brief ? z.briefTrunk : z.trunk, plug = brief ? z.brief : z.plug;
  // The last row and those under it are lower by its frame's title.
  const rowY = (row: number) => Math.round(first + row * pitch + (row >= LAST ? LAST_ROOM : 0) + (row > LAST ? z.pad : 0));
  const middle = Math.round((rowY(1) + trunk / 2 + rowY(LAST) - h / 2) / 2 + (HEAD - z.pad) / 2);
  const at: Record<string, CanvasRect> = {};
  const put = (id: string, col: number, y: number, height: number) => (at[id] = { x: xs[col]!, y: y - height / 2, w: card, h: height });
  // Another card may stand right over or under it.
  const plugH = Math.min(plug, pitch - ROW_MIN);
  const taken = new Set<number>();
  for (const it of items) {
    const place = PLACE[it.id];
    if (place) put(it.id, place[0], it.id === 'voice' ? middle : rowY(place[1]), it.id === TRUNK ? trunk : h);
    if (place?.[0] === PLUGIN_COL) taken.add(place[1]);
  }
  for (const it of items) {
    if (PLACE[it.id]) continue;
    const need = direct(it, byId)[0]?.split('|')[0];
    const near = Math.min(LAST - 1, Math.floor(PLACE[need ?? TRUNK]?.[1] ?? 1));
    // Level with what it needs, then down, then up, then under the last row.
    const rows = [...Array.from({ length: LAST - near }, (_, i) => near + i), ...Array.from({ length: near }, (_, i) => near - 1 - i)];
    let row = rows.find((r) => !taken.has(r));
    for (let r = LAST + 1; row === undefined; r++) if (!taken.has(r)) row = r;
    taken.add(row);
    put(it.id, PLUGIN_COL, rowY(row), plugH);
  }
  return { size, line: z.line, badge: z.badge, pad: { side: z.pad, top: HEAD, bottom: z.pad }, at, step: { x: xs[1]! - xs[0]!, y: pitch } };
}
