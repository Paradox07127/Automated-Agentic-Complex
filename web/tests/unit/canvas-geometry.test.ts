import { describe, expect, it } from 'vitest';
import { fitView, layout, zoomAt, type CanvasNodeBox } from '../../src/ui/canvas/geometry';

const box = (id: string, x: number, y: number, state: CanvasNodeBox['state'] = 'off'): CanvasNodeBox => ({ id, x, y, w: 186, h: 62, state });

// The feature canvas's first two groups and its two "any one" joins (features_canvas.py F / EDGES).
const NODES = [box('ai', 34, 110, 'lit'), box('krn', 34, 300), box('live', 34, 566), box('task', 350, 110, 'lit'), box('ext', 350, 300), box('cu', 350, 186)];
const JOINS = [
  { id: 'j1', ins: ['ai', 'krn'], outs: ['task', 'ext'], dx: -76 },
  { id: 'j2', ins: ['j1', 'live'], outs: ['cu'], dx: -34 },
];

describe('canvas geometry', () => {
  it('chains a join into a later one and lights it when any input is lit', () => {
    const g = layout(NODES, JOINS);
    expect(g.joins.get('j1')?.lit).toBe(true);
    expect(g.joins.get('j2')?.lit).toBe(true);
    expect(g.wires.find((w) => w.id === 'j2>cu')?.state).toBe('lit');
    expect(g.wires.find((w) => w.id === 'krn>j1')?.state).toBe('off');
  });

  it('fits both ends of a graph four times wider than the viewport', () => {
    const nodes = [box('start', 0, 0), box('end', 3800, 0)];
    const view = fitView(nodes, { w: 1000, h: 500 });
    expect(view.zoom).toBeGreaterThan(0);
    for (const n of nodes) {
      expect(n.x * view.zoom + view.x).toBeGreaterThanOrEqual(0);
      expect((n.x + n.w) * view.zoom + view.x).toBeLessThanOrEqual(1000);
    }
  });

  it('zooms about the pointer: the world point under it stays put', () => {
    const v = { x: 40, y: 20, zoom: 1 };
    const at = { x: 240, y: 120 };
    const z = zoomAt(v, 1.5, at);
    expect(z).toEqual({ x: -60, y: -30, zoom: 1.5 });
    expect(zoomAt(v, 0.5, at)).toEqual({ x: 140, y: 70, zoom: 0.5 });
    expect(zoomAt(v, 9, at).zoom).toBe(2);
    expect(zoomAt(v, 0.01, at).zoom).toBe(0.1);
  });
});
