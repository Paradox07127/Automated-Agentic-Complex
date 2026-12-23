import { cleanup, render } from '@testing-library/react';
import { createElement, type ReactElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChainEdit, MotionOverrides } from '../../src/bridge';
import i18n from '../../src/i18n';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { indexGraph } from '../../src/pages/character/graph/chainPath';
import { clipName, type ChainRow, type MotionGraph } from '../../src/pages/character/graph/graph';
import { GraphLibrary } from '../../src/pages/character/graph/GraphLibrary';
import { canvasOf } from '../../src/pages/character/graph/GraphNodes';
import { libraryItems } from '../../src/pages/character/graph/library';
import { chainsOf, layoutView, viewsOf, type GraphLayout, type GraphNode } from '../../src/pages/character/graph/layout';
import { candidates, packEntries, poolsOf, type Pool } from '../../src/pages/character/graph/pools';
import { checkGraph } from '../../src/pages/character/graph/problems';
import { chainOn, EMPTY_DRAFT, nextOverrides, setChain } from '../../src/pages/character/graph/draft';

const IDLE = 'idle_a';
const THINK = 'think_a';
const PONDER = 'ponder_start';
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

const text = (g: MotionGraph) => ({ g, ix: indexGraph(g), labelOf: (k: string) => k, nameOf: (c: string) => clipName(indexGraph(g), c), groupTitle: (x: string) => x, chainOn: () => true });
const one = (ref: GraphNode['ref']) => canvasOf({ nodes: [{ id: 'n', x: 0, y: 0, w: 10, h: 10, ports: { in: [], out: [] }, ref }], wires: [], frames: [] }, text(G0), null).nodes[0]!;

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('zh-Hans');
});

describe('画布节点', () => {
  it('keeps the idle graph’s triggers and base nodes from covering one another', () => {
    const graph = layoutView(G0, IX0, POOLS, 'idle', [], packEntries);
    const column = graph.nodes.filter((n) => n.ref.kind === 'base' || n.ref.kind === 'trigger');
    expect(column.length).toBeGreaterThan(1);
    for (const [i, a] of column.entries()) {
      for (const b of column.slice(i + 1)) {
        expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
      }
    }
  });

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
    expect(viewsOf(g, ix, pools).map((v) => v.id)).not.toContain('mmd');
    expect(chainsOf(g, ix, pools, 'mmd', packEntries)).toEqual([]);
    expect(checkGraph(g, ix, []).problems.map((p) => p.chain)).not.toContain(DANCE);
    expect(candidates(g, ix, 'sit', [])).not.toContain(DANCE);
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
});

describe('片段库', () => {
  it('shows a chain’s segment count in the length place, so cutting a long name never cuts the count', () => {
    const items = libraryItems(G0, IX0, POOLS, (x) => x);
    const { container } = render(createElement(GraphLibrary, { items, onPick: () => {} }));
    const row = container.querySelector(`[data-lib-item="${PONDER}"]`)!;
    expect(row.querySelector('[class*="name"]')!.textContent).toBe(clipName(IX0, PONDER));
    expect(row.querySelector('[class*="len"]')!.textContent).toBe('3 段');
  });
});

describe('chain switches', () => {
  const rows: ChainRow[] = [
    { key: 'unwired', label: 'unwired', def: false, required: false },
    { key: 'wired', label: 'wired', def: true, required: false },
  ];
  const stored: MotionOverrides = { chains: {}, pools: {}, blend_in: {} };

  it('saves a chain the pack leaves unwired as off once it is switched off, and shows it on without an override, as she plays it', () => {
    const off = setChain(EMPTY_DRAFT, 'unwired', false, true);
    expect(nextOverrides(stored, off, rows).chains).toEqual({ unwired: false });
    expect(chainOn(stored, EMPTY_DRAFT)('unwired')).toBe(true);
    expect(chainOn(stored, off)('unwired')).toBe(false);
  });
});
