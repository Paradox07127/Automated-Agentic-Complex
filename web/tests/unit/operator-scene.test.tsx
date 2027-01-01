// The operator page's first motion, its detail drawer and the fade on a switch.
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AvatarAction } from '../../src/bridge';
import { useDrawer, useSwitchFade } from '../../src/pages/character/charMotion';
import { useCompactScene } from '../../src/pages/character/compact';
import { firstPick } from '../../src/pages/character/operatorScene';

const row = (id: string, over: Partial<AvatarAction>) => ({ a: { id, ...over } as AvatarAction });

afterEach(() => void vi.restoreAllMocks());

describe('firstPick', () => {
  it('takes a motion she can play before one she cannot, even one she must have', () => {
    const rows = [row('gone', { missing: true }), row('must', { requiredReason: 'idle' } as Partial<AvatarAction>)];
    expect(firstPick(rows)?.a.id).toBe('must');
    expect(firstPick([...rows, row('wave', {})])?.a.id).toBe('wave');
    expect(firstPick(rows.slice(0, 1))?.a.id).toBe('gone');
  });
});

describe('useCompactScene', () => {
  const compact = (view: string, width: number, height: number) => {
    const scene = document.createElement('div');
    scene.dataset.view = view;
    scene.getBoundingClientRect = () => ({ width, height }) as DOMRect;
    const inside = scene.appendChild(document.createElement('div'));
    return renderHook(() => useCompactScene({ current: inside })).result.current;
  };
  it('is the same for the dance page as for the others, and not true of a scene with no height yet', () => {
    expect(compact('operator', 925, 515)).toBe(true);
    expect(compact('mmd', 925, 515)).toBe(true);
    expect(compact('mmd', 1400, 800)).toBe(false);
    expect(compact('operator', 925, 0)).toBe(false);
  });
});

describe('useDrawer', () => {
  const drawer = (width: number) => {
    const op = document.createElement('div');
    op.getBoundingClientRect = () => ({ width }) as DOMRect;
    return renderHook(() => useDrawer({ current: op })).result;
  };
  it('closes and opens where the panel is a drawer, and keeps a panel beside her open', () => {
    const narrow = drawer(900);
    act(() => narrow.current.toggle());
    expect(narrow.current.open).toBe(false);
    act(() => narrow.current.toggle());
    expect(narrow.current.open).toBe(true);
    const wide = drawer(1400);
    act(() => wide.current.toggle());
    expect(wide.current.open).toBe(true);
  });
});

describe('useSwitchFade', () => {
  it('fades the name on the page now, not the one of the section before', () => {
    const faded: Element[] = [];
    Element.prototype.animate = function (this: Element) {
      faded.push(this);
      return { finished: new Promise(() => {}), play() {}, cancel() {}, pause() {} } as unknown as Animation;
    };
    try {
      const mid = document.createElement('div');
      const named = () => {
        mid.innerHTML = '<div data-g="root"></div>';
        return mid.firstElementChild!;
      };
      const first = named();
      const ref = { current: mid };
      const { rerender } = renderHook(({ id }) => useSwitchFade(ref, id), { initialProps: { id: 'a' } });
      rerender({ id: 'b' });
      expect(faded).toContain(first);
      const second = named();
      rerender({ id: 'c' });
      expect(faded).toContain(second);
    } finally {
      delete (Element.prototype as { animate?: unknown }).animate;
    }
  });
});
