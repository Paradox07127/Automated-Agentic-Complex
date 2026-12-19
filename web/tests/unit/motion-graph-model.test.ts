// The motion editor's canvas model: node ids that follow the node, the clips kept off the editor, trigger and group names, and node words.
import { cleanup, render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChainEdit } from '../../src/bridge';
import i18n from '../../src/i18n';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { indexGraph } from '../../src/pages/character/graph/chainPath';
import { groupName, type MotionGraph } from '../../src/pages/character/graph/graph';
import { canvasOf } from '../../src/pages/character/graph/GraphNodes';
import { chainsOf, clipName, layoutView, triggerName, viewsOf, type GraphLayout, type GraphNode } from '../../src/pages/character/graph/layout';
import { candidates, packEntries, poolsOf, type Pool } from '../../src/pages/character/graph/pools';
import { checkGraph } from '../../src/pages/character/graph/problems';

const IDLE = 'idle_a';
const THINK = 'think_a';
const PONDER = 'ponder_start';
const PAT = 'pat_a';
const WAVE = 'wave_a';
const STAND_UP = 'stand_up_a';
const DANCE = 'imported_vmd_dance_a';

const G0 = MOTION_GRAPH as unknown as MotionGraph;
const IX0 = indexGraph(G0);
const POOLS = poolsOf(G0);

/** What a node stands for, whatever its id. */
const ident = (n: GraphNode) => {
  const r = n.ref;
  if (r.kind === 'seg') return `seg ${r.chain} ${r.seg.clip}`;
  if (r.kind === 'gap') return `gap ${r.chain} ${r.junction.from} ${r.junction.to}`;
  if (r.kind === 'back') return `back ${r.chain}`;
  if (r.kind === 'base') return `base ${r.base.clip}`;
  return `trigger ${r.pool.key}`;
};
const ids = (l: GraphLayout, keep: (n: GraphNode) => boolean = () => true) => Object.fromEntries(l.nodes.filter(keep).map((n) => [n.id, ident(n)]));
const frames = (l: GraphLayout) => Object.fromEntries(l.frames.map((f) => [f.id, f.chain]));

const text = (g: MotionGraph) => ({ g, ix: indexGraph(g), labelOf: (k: string) => k, nameOf: (c: string) => clipName(g, c), groupTitle: (x: string) => x, chainOn: () => true });
const one = (ref: GraphNode['ref']) => canvasOf({ nodes: [{ id: 'n', x: 0, y: 0, w: 10, h: 10, ports: { in: [], out: [] }, ref }], wires: [], frames: [] }, text(G0), null).nodes[0]!;

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('zh-Hans');
});

describe('画布节点', () => {
  it('keeps every node on its id when a clip is inserted into a chain or a chain leaves its trigger', () => {
    const before = layoutView(G0, IX0, POOLS, 'session.thinking', [], packEntries);
    const edits: ChainEdit[] = [{ op: 'insert', chain: PONDER, index: 1, clip: WAVE }];
    const after = layoutView(G0, IX0, POOLS, 'session.thinking', edits, packEntries);
    expect(ids(after, (n) => !(n.ref.kind === 'seg' && n.ref.seg.clip === WAVE))).toEqual(ids(before));
    expect(frames(after)).toEqual(frames(before));

    const off = (p: Pool) => (p.key === 'session.thinking' ? packEntries(p).filter((e) => e.clip !== THINK) : packEntries(p));
    const moved = layoutView(G0, IX0, POOLS, 'session.thinking', [], off);
    const ponder = (n: GraphNode) => n.ref.kind !== 'trigger' && n.ref.kind !== 'base' && n.ref.chain === PONDER;
    expect(ids(moved, ponder)).toEqual(ids(before, ponder));
    expect(frames(moved)[Object.keys(frames(before)).find((k) => frames(before)[k] === PONDER)!]).toBe(PONDER);
  });

  it('leaves MMD dances off the canvas, out of 检查 and out of a trigger’s choices', () => {
    const g: MotionGraph = {
      ...G0,
      groups: [...G0.groups, { id: 'mmd', title: 'MMD', parent: null }],
      clips: G0.clips.map((c) => (c.name === DANCE ? { ...c, group: 'mmd', stance: { start: 'sit', end: 'sit' } } : c)),
      edges: [...G0.edges, { from: IDLE, to: DANCE, kind: 'start', gap: 3, blend_s: 0.25 }],
      chains: { ...G0.chains, [DANCE]: [{ clip: DANCE, length_s: 12, loop: false }] },
    };
    const ix = indexGraph(g);
    const pools = poolsOf(g);
    expect(viewsOf(g, pools).map((v) => v.id)).not.toContain('mmd');
    expect(chainsOf(g, pools, 'mmd', packEntries)).toEqual([]);
    expect(checkGraph(g, ix, []).problems.map((p) => p.chain)).not.toContain(DANCE);
    expect(candidates(g, 'sit', [])).not.toContain(DANCE);
  });

  it('does not ask for a transition before a chain’s first segment, where none can go', () => {
    const at = (index: number) => {
      const n = one({ kind: 'gap', chain: PONDER, junction: { from: IDLE, to: STAND_UP, gap: null, blend: null, flags: [], where: 'entry' }, index });
      return render(n.children as ReactElement).container.textContent;
    };
    expect(at(0)).not.toContain('拖一段');
    cleanup();
    // Standing into a clip that starts seated: it asks for a sit-down.
    expect(at(1)).toContain('拖一段坐下过来');
  });

  it('marks a trigger with the game’s circled bolt and a gap with its red warning dot', () => {
    const glyphs = (n: ReturnType<typeof one>) =>
      [...render(n.children as ReactElement).container.querySelectorAll('[data-stub="KitGlyph"]')].map((g) => g.getAttribute('data-name'));
    expect(glyphs(one({ kind: 'trigger', pool: POOLS.find((p) => p.kind === 'tier')! }))).toEqual(['watch_electricity_icon']);
    cleanup();
    expect(glyphs(one({ kind: 'gap', chain: PONDER, junction: { from: IDLE, to: STAND_UP, gap: null, blend: null, flags: [], where: 'entry' }, index: 1 }))).toEqual(['icon_btn_lv3_warn']);
  });

  it('stands each stance under the triggers, so the wire into a chain’s first segment bends up to it', () => {
    const l = layoutView(G0, IX0, POOLS, 'idle', [], packEntries);
    const bases = l.nodes.filter((n) => n.ref.kind === 'base');
    const triggers = l.nodes.filter((n) => n.ref.kind === 'trigger');
    expect(bases.length).toBeGreaterThan(0);
    const column = [...bases, ...triggers].sort((a, b) => a.y - b.y);
    for (const n of column) expect(n.x).toBe(0);
    column.slice(1).forEach((n, i) => expect(n.y).toBeGreaterThanOrEqual(column[i]!.y + column[i]!.h));
    for (const b of bases) {
      const firstSegs = l.wires.filter((w) => w.from === `${b.id}:o` && w.state !== 'missing').map((w) => l.nodes.find((n) => `${n.id}:i` === w.to)!);
      for (const s of firstSegs) expect(s.x - (b.x + b.w)).toBeGreaterThanOrEqual(24);
    }
  });

  it('says a chain does not return without a “back to” before it', () => {
    const n = one({ kind: 'back', chain: PAT, back: null });
    expect(n.label).toBe('不回站姿');
    expect(render(n.children as ReactElement).container.textContent).toBe('不回站姿');
  });
});

describe('名称（英文）', () => {
  it('names a group’s own pool, an activity, a chat intent and a pool of one posture apart, in the display language', async () => {
    await i18n.changeLanguage('en');
    const title = (id: string) => G0.groups.find((x) => x.id === id)?.title ?? id;
    const pool = (o: Partial<Pool>): Pool => ({ key: 'x', kind: 'event', group: 'session.thinking', posture: 'stand', locked: null, entries: [], ...o });
    expect(triggerName(pool({ key: 'session.thinking' }), title)).toBe('Thinking');
    expect(triggerName(pool({ key: 'think', kind: 'activity', locked: 'locked' }), title)).toBe('Thinking');
    expect(triggerName(pool({ key: 'greet', kind: 'intent', group: 'speech', locked: 'locked' }), title)).toBe('Chat intent greet');
    expect(triggerName(pool({ key: 'session.thinking@sit', posture: 'sit' }), title)).toBe('Thinking │ Sit');
  });

  it('titles the views in the display language, and a group the app does not know by the pack’s title', async () => {
    await i18n.changeLanguage('en');
    expect(viewsOf(G0, POOLS).map((v) => v.title)).toEqual(['Base stance and bridges', 'Thinking', 'Clicks and entrance', 'Idle levels', 'Sitting down and seats']);
    expect(groupName({ ...G0, groups: [{ id: 'custom', title: '自定义', parent: null }] }, 'custom')).toBe('自定义');
  });

  it('reads a segment’s label with the display language’s commas', async () => {
    await i18n.changeLanguage('en');
    const l = layoutView(G0, IX0, POOLS, 'click', [], packEntries);
    const seg = canvasOf(l, text(G0), null).nodes.find((n) => n.label?.startsWith(PAT));
    expect(seg?.label).toBe('pat_a, Once, 2.2 s');
  });
});
