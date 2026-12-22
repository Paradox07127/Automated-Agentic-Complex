import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WireTurn } from '../../src/domain';
import { useBottomPin } from '../../src/pages/chat/useBottomPin';
import { useStreamScroll } from '../../src/pages/chat/useStreamScroll';
import { WIRE_TURNS } from './chatTurns';

afterEach(() => vi.unstubAllGlobals());

/** A 400 px tall scroller over `height` px of content; `scrollTop` clamps as a browser's does. */
function scroller(height: number) {
  const el = document.createElement('div');
  el.appendChild(document.createElement('div'));
  let h = height;
  let top = 0;
  Object.defineProperty(el, 'clientHeight', { get: () => 400 });
  Object.defineProperty(el, 'scrollHeight', { get: () => h });
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => (top = Math.max(0, Math.min(v, h - 400))) });
  const scrollTo = (v: number) => {
    el.scrollTop = v;
    el.dispatchEvent(new Event('scroll'));
  };
  return { el, scrollTo, grow: (by: number) => (h += by) };
}

describe('the stream keeps to the bottom', () => {
  it('follows new content again once the user scrolls back down to the bottom', () => {
    const grown: Array<() => void> = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) {
        grown.push(cb);
      }
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => (f(0), 0));
    const s = scroller(1000);
    renderHook(() => useBottomPin({ current: s.el }, true, ['conv-a']));
    expect(s.el.scrollTop).toBe(600);
    s.scrollTo(300);
    s.scrollTo(600);
    s.grow(200);
    grown.forEach((cb) => cb());
    expect(s.el.scrollTop).toBe(800);
  });
});

describe('a link to a turn', () => {
  /** Her 100 px tall reply row of turn `id`, `y` px down the content. */
  function row(s: ReturnType<typeof scroller>, id: string, y: number) {
    const r = document.createElement('div');
    r.dataset.kind = 'ai';
    r.dataset.turn = id;
    Object.defineProperty(r, 'offsetHeight', { get: () => 100 });
    r.getBoundingClientRect = () => ({ top: y - s.el.scrollTop }) as DOMRect;
    s.el.firstElementChild!.appendChild(r);
    return r;
  }
  const turn = (id: string, reply: string): WireTurn => ({ ...WIRE_TURNS[0]!, turn_id: id, reply, state: 'completed' });

  it('centres the newly linked turn when the link moves to another turn of the same conversation', () => {
    const s = scroller(2000);
    s.el.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    const t1 = row(s, 'T1', 400);
    const t2 = row(s, 'T2', 1400);
    const wire = [turn('T1', '一'), turn('T2', '二')];
    t1.dataset.sel = '';
    const { rerender } = renderHook(({ aim }) => useStreamScroll({ current: s.el }, aim, wire, 'conv-a'), { initialProps: { aim: 'T1' } });
    expect(s.el.scrollTop).toBe(250);
    delete t1.dataset.sel;
    t2.dataset.sel = '';
    rerender({ aim: 'T2' });
    expect(s.el.scrollTop).toBe(1250);
  });

  it('rests at the bottom when the linked turn has no reply row', () => {
    const s = scroller(2000);
    // A line of hers that ended with nothing said: a line of his with an empty reply keeps a row.
    renderHook(() => useStreamScroll({ current: s.el }, 'T1', [{ ...turn('T1', ''), source: 'proactive' }], 'conv-a'));
    expect(s.el.scrollTop).toBe(1600);
  });
});
