import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { AnnotateRoot } from '../../src/surfaces/desktop/AnnotateRoot';
import type { AnnotationStyle, PageAnnotation } from '../../../protocol/ui-bridge/annotations.mts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const rect = { x: 100, y: 100, width: 200, height: 40 };
const step = (id: string, more: Partial<PageAnnotation> = {}): PageAnnotation[] => [
  { id, kind: 'box', rect, drawMs: 300, act: true, ...more }, { id: `${id}-p`, kind: 'pointer', rect, from: { x: 10, y: 10 }, drawMs: 300, act: true, ...more }];

function open(style: AnnotationStyle) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  let push!: Parameters<typeof bridge.annotate.onState>[0];
  vi.spyOn(bridge.annotate, 'onState').mockImplementation((cb) => {
    push = cb;
    return () => {};
  });
  window.agenticComplex = bridge;
  const { container } = render(<AnnotateRoot />);
  return { container, show: (annotations: PageAnnotation[], s: AnnotationStyle | undefined = style) => act(() => push({ annotations, ...(s && { style: s }) })) };
}
const ys = (d: string) => [...d.matchAll(/-?[\d.]+ (-?[\d.]+)/g)].map((m) => Number(m[1]));

it('marks a step in ink with one stroke that stays below the control', () => {
  const { container, show } = open({ stroke: 'ink', color: '#102030' });
  show([...step('a'), { id: 'press', kind: 'ring', rect, drawMs: 120, act: true }, { id: 'done', kind: 'sketch', rect, drawMs: 120, act: true }]);
  const drawn = [...container.querySelectorAll('g[data-kind]')];
  expect(drawn.map((g) => (g as HTMLElement).dataset.kind)).toEqual(['box']);
  const outline = ys([...drawn[0]!.querySelectorAll('path')].map((p) => p.getAttribute('d')).join(' '));
  expect(Math.min(...outline)).toBeGreaterThan(rect.y + rect.height);
  // A click she makes without a box before it.
  show([{ id: 'press', kind: 'ring', rect, drawMs: 120, act: true }]);
  expect([...container.querySelectorAll<HTMLElement>('g[data-kind]')].map((g) => g.dataset.kind)).toEqual(['ring']);
});

it('keeps the mouse pointer between two steps and draws nothing else for them', () => {
  const { container, show } = open({ stroke: 'cursor' });
  const cursor = () => container.querySelector<HTMLElement>('[data-cursor]');
  show([{ id: 'press', kind: 'ring', rect, drawMs: 120, act: true }]);
  expect(cursor()?.dataset.shown).toBe('true');
  show(step('a'));
  expect(container.querySelectorAll('g[data-kind]')).toHaveLength(0);
  expect(cursor()?.dataset.shown).toBe('true');
  show([], undefined);
  expect(cursor()?.dataset.shown).toBe('true');
  show([{ id: 'n', kind: 'box', rect, drawMs: 300 }]);
  expect(container.querySelectorAll('g[data-kind=box]')).toHaveLength(1);
});

it('counts a hold down round the button over its whole time, without a press ripple, and drops it with the annotation', () => {
  const { container, show } = open({ stroke: 'cursor' });
  const hold = (more: Partial<PageAnnotation> = {}): PageAnnotation => ({ id: 'h', kind: 'hold', rect: { x: 186, y: 106, width: 28, height: 28 }, drawMs: 5000, act: true, ...more });
  const ring = () => container.querySelector<HTMLElement>('[data-hold]');
  // Right after another step, when an act's own strokes are cut short.
  show(step('a'));
  show([...step('b'), hold()]);
  expect(ring()?.style.getPropertyValue('--hold-ms')).toBe('5000ms');
  expect([ring()?.style.left, ring()?.style.top]).toEqual(['200px', '120px']);
  expect(ring()?.textContent).toBe('54321');
  expect(container.querySelectorAll('g[data-kind], [class*=ripple]')).toHaveLength(0);
  expect(container.querySelector<HTMLElement>('[data-cursor]')?.dataset.shown).toBe('true');
  show([...step('c'), { id: 'press', kind: 'ring', rect, drawMs: 120, act: true }]);
  expect(container.querySelectorAll('[class*=ripple]')).toHaveLength(1);
  show([hold({ fading: true })]);
  expect(ring()).toBeNull();
  show([hold()], { stroke: 'ink', color: '#102030' });
  expect(ring()).not.toBeNull();
  expect(container.querySelectorAll('g[data-kind]')).toHaveLength(0);
  show([]);
  expect(ring()).toBeNull();
});
