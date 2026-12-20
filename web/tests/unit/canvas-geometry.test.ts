import { describe, expect, it } from 'vitest';
import {
  fitView,
  groupFrame,
  hotWires,
  joinPoint,
  layout,
  portPoint,
  related,
  revealView,
  wireMid,
  wirePath,
  zoomAt,
  type CanvasNodeBox,
} from '../../src/ui/canvas/geometry';

const box = (id: string, x: number, y: number, state: CanvasNodeBox['state'] = 'off'): CanvasNodeBox => ({ id, x, y, w: 186, h: 62, state });

// The feature canvas's first two groups and its two "any one" joins (features_canvas.py F / EDGES).
const NODES = [box('ai', 34, 110, 'lit'), box('krn', 34, 300), box('live', 34, 566), box('task', 350, 110, 'lit'), box('ext', 350, 300), box('cu', 350, 186)];
const JOINS = [
  { id: 'j1', ins: ['ai', 'krn'], outs: ['task', 'ext'], dx: -76 },
  { id: 'j2', ins: ['j1', 'live'], outs: ['cu'], dx: -34 },
];

describe('canvas geometry', () => {
  it('draws a wire as a horizontal cubic whose handles reach half the gap, at least 24', () => {
    expect(wirePath({ x: 0, y: 0 }, { x: 200, y: 50 })).toBe('M0,0 C100,0 100,50 200,50');
    expect(wirePath({ x: 0, y: 0 }, { x: 10, y: 50 })).toBe('M0,0 C24,0 -14,50 10,50');
    expect(wireMid({ x: 0, y: 0 }, { x: 200, y: 50 })).toEqual({ x: 100, y: 25 });
  });

  it('routes a wire whose end lies left of its start below the line, off the two nodes', () => {
    const d = wirePath({ x: 300, y: 40 }, { x: 0, y: 40 });
    const [, c1y, , c2y] = d.split(' C')[1]!.split(/[ ,]/).map(Number);
    expect(c1y).not.toBe(40);
    expect(c2y).not.toBe(40);
  });

  it('puts the midpoint on the drawn curve at t = 0.5, forwards and backwards', () => {
    const half = (d: string) => {
      const [ax, ay, c1x, c1y, c2x, c2y, bx, by] = d.match(/-?[\d.]+/g)!.map(Number) as [number, number, number, number, number, number, number, number];
      return { x: (ax + 3 * c1x + 3 * c2x + bx) / 8, y: (ay + 3 * c1y + 3 * c2y + by) / 8 };
    };
    const pairs = [
      [{ x: 0, y: 0 }, { x: 200, y: 50 }],
      [{ x: 300, y: 40 }, { x: 0, y: 40 }],
      [{ x: 300, y: 40 }, { x: 280, y: 120 }],
    ] as const;
    for (const [a, b] of pairs) expect(wireMid(a, b)).toEqual(half(wirePath(a, b)));
    expect(wireMid({ x: 300, y: 40 }, { x: 0, y: 40 }).y).toBeGreaterThan(40);
  });

  it('spaces ports evenly down a side', () => {
    const r = { x: 10, y: 20, w: 100, h: 60 };
    expect(portPoint(r, 'in', 0, 1)).toEqual({ x: 10, y: 50 });
    expect(portPoint(r, 'out', 1, 2)).toEqual({ x: 110, y: 60 });
  });

  it('puts a port at its own height when it names one', () => {
    const r = { x: 10, y: 20, w: 100, h: 60 };
    expect(portPoint(r, 'out', 1, 2, 44)).toEqual({ x: 110, y: 64 });
    const n = { id: 'n', x: 0, y: 0, w: 108, h: 66, ports: { in: [{ id: 's', y: 11 }, { id: 'i', y: 44 }], out: [{ id: 'o', y: 44 }] } };
    const m = { id: 'm', x: 300, y: 10, w: 108, h: 66, ports: { in: [{ id: 's', y: 11 }, { id: 'i' }] } };
    const g = layout([n, m], [], [{ from: 'n:o', to: 'm:s' }, { from: 'n:o', to: 'm:i' }]);
    expect(g.wires[0]?.d).toBe('M108,44 C204,44 204,21 300,21');
    // A port without a height keeps the even spacing.
    expect(g.wires[1]?.d).toBe('M108,44 C204,44 204,54 300,54');
  });

  it('places an any-one diamond left of the outputs, level with a single output or midway over all ends', () => {
    const [ai, krn, , task, ext, cu] = NODES;
    // ys: ai 141, krn 331, task 141, ext 331 -> midway 236.
    expect(joinPoint([ai!, krn!], [task!, ext!], -76)).toEqual({ x: 274, y: 236 });
    expect(joinPoint([ai!], [cu!])).toEqual({ x: 306, y: 217 });
  });

  it('chains a join into a later one and lights it when any input is lit', () => {
    const g = layout(NODES, JOINS);
    expect(g.joins.get('j1')).toEqual({ at: { x: 274, y: 236 }, lit: true });
    expect(g.joins.get('j2')).toEqual({ at: { x: 316, y: 217 }, lit: true });
    const j1j2 = g.wires.find((w) => w.id === 'j1>j2');
    // From j1's right tip to j2's left tip.
    expect(j1j2?.d).toBe('M284,236 C308,236 282,217 306,217');
    expect(g.wires.find((w) => w.id === 'j2>cu')?.state).toBe('lit');
    expect(g.wires.find((w) => w.id === 'krn>j1')?.state).toBe('off');
  });

  it('ends a wire on a named port', () => {
    const n = { id: 'n', x: 0, y: 0, w: 100, h: 90, ports: { in: [{ id: 's' }, { id: 'i' }], out: [{ id: 'o' }] } };
    const m = { id: 'm', x: 300, y: 0, w: 100, h: 90, ports: { in: [{ id: 's' }, { id: 'i' }] } };
    const g = layout([n, m], [], [{ from: 'n:o', to: 'm:i', state: 'missing' }]);
    expect(g.wires[0]).toMatchObject({ id: 'n:o>m:i', state: 'missing', d: 'M100,45 C200,45 200,60 300,60', mid: { x: 200, y: 52.5 } });
  });

  it('frames a group round its members, with room for the title on top', () => {
    expect(groupFrame([{ x: 34, y: 110, w: 186, h: 62 }, { x: 34, y: 186, w: 186, h: 62 }])).toEqual({ x: 20, y: 76, w: 214, h: 186 });
    expect(layout(NODES, [], [], [{ id: 'g', members: ['ai', 'gone'] }]).frames.get('g')).toEqual({ x: 20, y: 76, w: 214, h: 110 });
  });

  it('fits every node into the viewport, centred, within 10-200 %', () => {
    const v = fitView([{ x: 100, y: 100, w: 400, h: 200 }], { w: 864, h: 664 }, 32);
    expect(v).toEqual({ x: 32 - 200, y: 132 - 200, zoom: 2 });
    expect(fitView([{ x: 0, y: 0, w: 4000, h: 100 }], { w: 1000, h: 500 }, 0).zoom).toBe(0.25);
    const small = fitView([{ x: 0, y: 0, w: 40000, h: 100 }], { w: 1000, h: 500 }, 0);
    expect(small.zoom).toBe(0.1);
    expect(small.x).toBe(-1500);
  });

  it('zooms about the pointer: the world point under it stays put', () => {
    const v = { x: 40, y: 20, zoom: 1 };
    const at = { x: 240, y: 120 };
    const z = zoomAt(v, 1.5, at);
    expect(z).toEqual({ x: -60, y: -30, zoom: 1.5 });
    expect(((at.x - z.x) / z.zoom)).toBe((at.x - v.x) / v.zoom);
    expect(zoomAt(v, 9, at).zoom).toBe(2);
  });

  it('pans just enough to show a node', () => {
    const v = { x: 0, y: 0, zoom: 1 };
    expect(revealView(v, { x: 10, y: 10, w: 50, h: 50 }, { w: 400, h: 300 }, 0)).toBe(v);
    expect(revealView(v, { x: 500, y: -40, w: 50, h: 50 }, { w: 400, h: 300 }, 10)).toEqual({ x: -160, y: 50, zoom: 1 });
  });

  it('marks the selected node\'s wires and, through a join, those on its far side', () => {
    const g = layout(NODES, JOINS, [{ from: 'ai', to: 'live' }]);
    expect([...hotWires(g.wires, JOINS, 'cu')].sort()).toEqual(['j1>j2', 'j2>cu', 'live>j2']);
    expect([...hotWires(g.wires, JOINS, 'ai')].sort()).toEqual(['ai>j1', 'ai>live', 'j1>ext', 'j1>task']);
    expect(hotWires(g.wires, JOINS, null).size).toBe(0);
  });

  it('lists what moves with a node: its joins and the joins they feed, their wires, its groups', () => {
    const g = layout(NODES, JOINS, [{ from: 'ai', to: 'live' }]);
    const r = related('ai', g.wires, JOINS, [{ id: 'g1', members: ['ai'] }, { id: 'g2', members: ['task'] }]);
    expect([...r.joins]).toEqual(['j1', 'j2']);
    expect([...r.wires].sort()).toEqual(['ai>j1', 'ai>live', 'j1>ext', 'j1>j2', 'j1>task', 'j2>cu', 'krn>j1', 'live>j2']);
    expect([...r.groups]).toEqual(['g1']);
  });
});
