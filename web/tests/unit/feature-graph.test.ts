import { expect, it } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { covers, featureGraph, sideWidth, treeLayout, type FeatureItem } from '../../src/pages/features/graph';

const plugin = (id: string, ...requires: string[]): FeatureItem => ({ id, requires });
const graph = (items: readonly FeatureItem[], on: string[], warned: string[] = []) => featureGraph(items, (id) => on.includes(id), new Set(warned));
const wire = (g: ReturnType<typeof graph>, from: string, to: string) => g.wires.find((w) => w.from === from && w.to === to)?.state;
const node = (g: ReturnType<typeof graph>, id: string) => g.nodes.find((n) => n.id === id);

it('says of a feature that is on which one to turn on first, through those between', () => {
  const items = [plugin('a'), plugin('b', 'a'), plugin('c', 'b')];
  const g = graph(items, ['b', 'c'], ['c']);
  expect(node(g, 'b')).toMatchObject({ state: 'wait', first: 'a' });
  expect(node(g, 'c')).toMatchObject({ state: 'wait', first: 'a' });
  expect([wire(g, 'a', 'b'), wire(g, 'b', 'c')]).toEqual(['wait', 'wait']);
  expect(node(graph(items, ['a', 'b', 'c'], ['c']), 'c')).toMatchObject({ state: 'warn', first: null });
});

it('one running alternative is enough, and the other one is not waited for', () => {
  const items = [plugin('a'), plugin('b'), plugin('c', 'a|b')];
  const g = graph(items, ['a', 'c']);
  expect(node(g, 'c')!.state).toBe('lit');
  const join = g.joins[0]!;
  expect([join.state, wire(g, 'a', join.id), wire(g, 'b', join.id), wire(g, join.id, 'c')]).toEqual(['lit', 'lit', 'off', 'lit']);
  expect(node(graph(items, ['c']), 'c')).toMatchObject({ state: 'wait', first: 'a' });
});

it('draws no wire that another one already implies', () => {
  const g = graph([plugin('a'), plugin('b', 'a'), plugin('c', 'a', 'b')], []);
  expect(g.wires.map((w) => `${w.from}>${w.to}`)).toEqual(['a>b', 'b>c']);
});

it.each([[1280, 740], [900, 540], [1000, 640], [1183, 700], [1184, 700], [1720, 940]].flatMap(([w, h]) => [[w!, h!, 1], [w!, h!, 7]] as const))('no two cards meet in a %d x %d page, with the details open or not, with %d plug-ins', (w, h, mine) => {
  const items = [...PLUGINS, ...Array.from({ length: mine }, (_, i) => plugin(`mine${i}`, 'light_ai', ...(i % 2 ? [] : ['screen_reading'])))];
  for (const side of covers(w) ? [0] : [0, sideWidth(w)]) {
    for (const brief of [false, true]) {
      const at = Object.entries(treeLayout(items, { w, h }, side, brief).at);
      expect(at).toHaveLength(items.length);
      for (const [i, [a, p]] of at.entries()) {
        expect(p.x >= 0 && p.x + p.w <= w - side, a).toBe(true);
        for (const [b, q] of at.slice(i + 1)) expect(p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h, `${a} on ${b}`).toBe(false);
      }
    }
  }
});

it.each([[720, 420], [900, 480], [900, 540], [1280, 580], [1280, 660]])('every built-in card stands clear of the keys along the bottom of a %d x %d page', (w, h) => {
  for (const side of covers(w) ? [0] : [0, sideWidth(w)])
    for (const [id, p] of Object.entries(treeLayout(PLUGINS, { w, h }, side, false).at)) expect(p.y + p.h, id).toBeLessThanOrEqual(h - 46);
});

it('a plug-in that needs a card set between two rows takes a whole row', () => {
  const at = Object.entries(treeLayout([...PLUGINS, plugin('mine', 'voice')], { w: 1280, h: 740 }, 0, false).at);
  const mine = at.find(([id]) => id === 'mine')![1];
  for (const [id, p] of at) if (id !== 'mine') expect(p.x < mine.x + mine.w && mine.x < p.x + p.w && p.y < mine.y + mine.h && mine.y < p.y + p.h, id).toBe(false);
});
