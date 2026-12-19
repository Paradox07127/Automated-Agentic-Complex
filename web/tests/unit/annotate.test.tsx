// `stack.html#/annotate`: her annotations over other apps' windows, each with a close button while the pointer is over it.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AnnotateOverlayState } from '../../src/bridge/protocol';
import { AnnotateRoot } from '../../src/surfaces/desktop/AnnotateRoot';
import { InkRenderer } from '../../src/surfaces/desktop/inkBrush';

// The game's brush art never loads under jsdom; `stubbed` stands in for the shared renderer while it is set.
const ink = vi.hoisted(() => ({ stubbed: false, renderer: undefined as unknown, listeners: new Set<() => void>() }));
vi.mock('../../src/surfaces/desktop/inkBrush', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/surfaces/desktop/inkBrush')>();
  const { useSyncExternalStore } = await import('react');
  const now = () => (ink.stubbed ? ink.renderer : real.inkRendererNow()) as ReturnType<typeof real.inkRendererNow>;
  return { ...real, inkRendererNow: now,
    useInkRenderer: () => useSyncExternalStore((f) => (ink.listeners.add(f), () => void ink.listeners.delete(f)), now) };
});
const setRenderer = (r: unknown) => act(() => {
  ink.stubbed = true;
  ink.renderer = r;
  ink.listeners.forEach((f) => f());
});

afterEach(() => {
  ink.stubbed = false;
  ink.renderer = undefined;
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
});

const rect = { x: 100, y: 100, width: 200, height: 40 };
const ALL: AnnotateOverlayState = {
  annotations: [
    { id: 'b', kind: 'box', rect, drawMs: 300 },
    { id: 'r', kind: 'ring', rect: { ...rect, y: 200 }, drawMs: 300 },
    { id: 'a', kind: 'arrow', rect: { ...rect, y: 300 }, from: { x: 600, y: 500 }, drawMs: 300 },
    { id: 'l', kind: 'label', rect: { ...rect, y: 400 }, text: '保存按钮', drawMs: 300 },
    { id: 'p', kind: 'pointer', rect: { ...rect, y: 500 }, from: { x: 700, y: 100 }, drawMs: 300 },
  ],
};

function mount(state: AnnotateOverlayState = ALL) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  let push: (s: AnnotateOverlayState) => void = () => {};
  vi.spyOn(bridge.annotate, 'onState').mockImplementation((cb) => {
    push = cb;
    cb(state);
    return () => {};
  });
  const calls = {
    dismiss: vi.spyOn(bridge.annotate, 'dismiss'),
    regions: vi.spyOn(bridge.window, 'setInteractiveRegions'),
  };
  window.agenticComplex = bridge;
  const { container } = render(<AnnotateRoot />);
  return { calls, container, show: (s: AnnotateOverlayState) => act(() => push(s)) };
}

const kind = (c: HTMLElement, k: string) => c.querySelector(`[data-kind="${k}"]`);

describe('AnnotateRoot', () => {
  it('renders page text without the brush, protects contrast and dismisses only the hovered entry', () => {
    const typography = { family: 'mono', size: 16, weight: 500, ink: '#d5dfeb', paper: '#121923', layout: 'inline' } as const;
    const { container, calls } = mount({ style: { stroke: 'ink', color: '#101010' }, annotations: [
      { id: 'memo', kind: 'label', rect, typography, text: 'Q3 - Q2', drawMs: 300 },
      { id: 'light', kind: 'note', rect: { ...rect, y: 300 }, typography: { ...typography, paper: '#eeeeee' }, text: '复核', drawMs: 300 },
    ] });
    const label = screen.getByText('Q3 - Q2');
    expect(label.style.fontFamily).toContain('monospace');
    expect(label.style.fontSize).toBe('16px');
    expect(label.style.color).toBe('rgb(213, 223, 235)');
    expect(screen.getByText('复核').style.color).toBe('black');
    expect(container.querySelector('[data-underline]')).toBeNull();
    fireEvent.mouseMove(window, { clientX: rect.x, clientY: rect.y });
    fireEvent.click(screen.getByRole('button', { name: '关闭标注' }));
    expect(calls.dismiss).toHaveBeenCalledWith('memo');
  });

  it('fits a long inline explanation to its column and follows the new hover location', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 560, 28));
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(480);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(28);
    const typography = { family: 'mono', size: 16, weight: 400, ink: '#e7faff', paper: '#121923', layout: 'inline' } as const;
    const space = { x: -60, y: 8, width: 490, height: 80, above: 24, size: 14, lineHeight: 28 };
    const { calls } = mount({ annotations: [{ id: 'fit', kind: 'note', rect, text: 'Check the denominator', typography, space, drawMs: 300 }] });
    const note = screen.getByText('Check the denominator');
    expect(note.style.left).toBe('40px');
    expect(note.style.fontSize).toBe('12px');
    expect(note.style.lineHeight).toBe('28px');
    fireEvent.mouseMove(window, { clientX: 48, clientY: 120 });
    fireEvent.click(screen.getByRole('button', { name: '关闭标注' }));
    expect(calls.dismiss).toHaveBeenCalledWith('fit');
  });

  it('keeps a multi-line note beside a corner target and treats its title and body as text', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(310);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(130);
    const x = window.innerWidth - 48, y = window.innerHeight - 30;
    const { container, calls } = mount({ annotations: [
      { id: 'memo', kind: 'note', rect: { x, y, width: 40, height: 20 }, text: '周报\n<em>明细</em>\n三笔未核对', drawMs: 300 },
    ] });
    const note = kind(container, 'note') as HTMLElement;
    expect(Number.parseFloat(note.style.left) + 310).toBeLessThan(x);
    expect(Number.parseFloat(note.style.top) + 130).toBeLessThanOrEqual(window.innerHeight);
    expect(screen.getByText('周报')).toBeTruthy();
    expect(note.textContent).toContain('<em>明细</em>\n三笔未核对');
    expect(screen.queryByRole('button')).toBeNull();
    fireEvent.mouseMove(window, { clientX: x - 70, clientY: y - 30 });
    fireEvent.click(screen.getByRole('button', { name: '关闭标注' }));
    expect(calls.dismiss).toHaveBeenCalledWith('memo');
  });

  it('draws each kind as its own shape', () => {
    const { container } = mount();
    expect(kind(container, 'box')?.querySelector('rect')).toBeTruthy();
    expect(kind(container, 'ring')?.querySelector('ellipse')).toBeTruthy();
    // The shaft and the two strokes of the head.
    expect(kind(container, 'arrow')?.querySelector('path')?.getAttribute('d')).toMatch(/^M 600 500 L .* M .* L .* L /);
    expect(kind(container, 'pointer')?.querySelector('circle')).toBeTruthy();
    expect(screen.getByText('保存按钮').getAttribute('data-kind')).toBe('label');
    // Nothing takes the pointer until it is over one.
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the close button over an annotation, reports it as the only region and closes that annotation', async () => {
    const v = mount();
    fireEvent.mouseMove(window, { clientX: 150, clientY: 210 });
    const close = screen.getByRole('button', { name: '关闭标注' });
    await act(async () => {});
    const last = v.calls.regions.mock.calls.at(-1)!;
    expect(last[0]).toHaveLength(1);
    fireEvent.click(close);
    expect(v.calls.dismiss).toHaveBeenCalledWith('r');
    // Away from every annotation the button goes and no region is left.
    fireEvent.mouseMove(window, { clientX: 900, clientY: 50 });
    expect(screen.queryByRole('button')).toBeNull();
    await act(async () => {});
    expect(v.calls.regions.mock.calls.at(-1)![0]).toEqual([]);
  });

  it('reports the measured area of a label without intercepting input and releases it on fade', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(209, 182, 124, 26));
    const box = { id: 'target', kind: 'box', rect, text: '地址', drawMs: 300 } as const;
    const v = mount({ annotations: [box] });
    await act(async () => {});
    expect(v.calls.regions.mock.calls.at(-1)).toEqual([[], [{ x: 209, y: 182, w: 124, h: 26 }]]);
    await v.show({ annotations: [{ ...box, fading: true }] });
    await act(async () => {});
    expect(v.calls.regions.mock.calls.at(-1)).toEqual([[], []]);
  });

  it('without a style draws the plain lines it always drew', () => {
    const { container } = mount({ annotations: ALL.annotations.map((a) => (a.kind === 'box' ? { ...a, text: '地址' } : a)) });
    expect(container.innerHTML).toMatchInlineSnapshot(`"<div class="_root_a66c89" data-theme="dark"><svg class="_layer_a66c89" aria-hidden="true"><g data-kind="box"><rect class="_line_a66c89 _draw_a66c89 _box_a66c89" style="--draw-ms: 300ms;" pathLength="1" x="100" y="100" width="200" height="40"></rect></g><g data-kind="ring"><ellipse class="_line_a66c89 _draw_a66c89" style="--draw-ms: 300ms;" pathLength="1" cx="200" cy="220" rx="106" ry="26"></ellipse></g><g data-kind="arrow"><path class="_line_a66c89 _draw_a66c89" style="--draw-ms: 300ms;" pathLength="1" d="M 600 500 L 248.0921304651449 341.6414587093152 M 255.44242268306056 351.12687932788816 L 248.0921304651449 341.6414587093152 L 260.0661317961248 340.8519701877453"></path></g><g data-kind="label"></g><g data-kind="pointer"><g class="_fly_a66c89" style="--draw-ms: 300ms; --dx: 500px; --dy: -420px;"><circle class="_dot_a66c89" cx="200" cy="520" r="6"></circle></g></g></svg><span data-glass="" class="_label_a66c89 _fade_a66c89" style="left: 308px; top: 120px; --draw-ms: 300ms;">地址</span><span data-glass="" class="_label_a66c89 _fade_a66c89" style="left: 308px; top: 420px; --draw-ms: 0ms;" data-kind="label">保存按钮</span></div>"`);
  });

  describe('in ink', () => {
    const INK = { stroke: 'ink', color: '#1e1a17' } as const;
    const SMALL = { x: 300, y: 300, width: 24, height: 24 }, WIDE = { x: 200, y: 300, width: 400, height: 28 };
    const inked = (id: string, r: typeof rect): AnnotateOverlayState => ({
      style: INK,
      annotations: [
        { id: `${id}-box`, kind: 'box', rect: r, text: '地址', drawMs: 300 },
        { id: `${id}-ring`, kind: 'ring', rect: r, drawMs: 300 },
        { id: `${id}-arrow`, kind: 'arrow', rect: r, from: { x: 40, y: 620 }, drawMs: 300 },
        { id: `${id}-label`, kind: 'label', rect: r, text: '保存', drawMs: 300 },
        { id: `${id}-pointer`, kind: 'pointer', rect: r, from: { x: 900, y: 40 }, drawMs: 300 },
      ],
    });
    /** The `d` of each filled brush path of kind `k`, the masks' guide lines left out. */
    const strokes = (c: HTMLElement, k: string) =>
      [...(kind(c, k)?.querySelectorAll('path') ?? [])].filter((p) => !p.closest('mask')).map((p) => p.getAttribute('d')!);
    const points = (d: string) => {
      const n = d.match(/-?\d+(\.\d+)?/g)!.map(Number);
      return Array.from({ length: n.length / 2 }, (_, i) => ({ x: n[2 * i]!, y: n[2 * i + 1]! }));
    };
    /** The translate of the group a mark of kind `k` is drawn under, if any. */
    const offset = (c: HTMLElement, k: string) => {
      const m = kind(c, k)?.querySelector('g[transform]')?.getAttribute('transform')?.match(/translate\((-?[\d.]+)[ ,]+(-?[\d.]+)\)/);
      return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
    };
    /** The page points of each filled brush path of kind `k`. */
    const marks = (c: HTMLElement, k: string) => {
      const o = offset(c, k) ?? { x: 0, y: 0 };
      return [...(kind(c, k)?.querySelectorAll('g[fill] > path') ?? [])].filter((p) => !p.closest('mask'))
        .map((p) => points(p.getAttribute('d')!).map((q) => ({ x: q.x + o.x, y: q.y + o.y })));
    };
    /** A short digest of the filled brush paths of kind `k`, to pin a shape without spelling out its outline. */
    const digest = (c: HTMLElement, k: string) => {
      const text = strokes(c, k).join('|');
      let h = 2166136261;
      for (const ch of text) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619);
      return { length: text.length, hash: (h >>> 0).toString(16) };
    };

    it('draws each kind as brush paths in the style color, no plain line left', () => {
      const { container } = mount(inked('a', rect));
      for (const k of ['box', 'ring', 'arrow', 'pointer']) {
        expect(strokes(container, k).length, k).toBeGreaterThan(0);
        expect(kind(container, k)?.querySelector('[fill="#1e1a17"]'), k).toBeTruthy();
      }
      expect(container.querySelector('rect, ellipse, circle')).toBeNull();
      // The label's text as it was, a short stroke under it.
      const label = screen.getByText('保存');
      expect(label.getAttribute('data-kind')).toBe('label');
      expect(label.parentElement?.querySelector('[data-underline] path')).toBeTruthy();
    });

    it('draws the same id the same each time and another id otherwise', () => {
      const first = mount(inked('a', rect));
      const a = ['box', 'ring', 'arrow', 'pointer'].map((k) => strokes(first.container, k));
      cleanup();
      const again = mount(inked('a', rect));
      expect(['box', 'ring', 'arrow', 'pointer'].map((k) => strokes(again.container, k))).toEqual(a);
      cleanup();
      const other = mount(inked('b', rect));
      ['box', 'ring', 'arrow', 'pointer'].forEach((k, i) => expect(strokes(other.container, k), k).not.toEqual(a[i]));
    });

    it('keeps a chart pointer on its own data point when a separate button is framed', () => {
      const target = { x: 183, y: 321, width: 12, height: 12 };
      const s = inked('other', rect);
      s.annotations.unshift({ id: 'chart', kind: 'pointer', rect: target, from: { x: 900, y: 348 }, drawMs: 300 });
      const { container } = mount(s);
      const drop = marks(container, 'pointer')[0]!;
      for (const axis of ['x', 'y'] as const) {
        const values = drop.map(p => p[axis]);
        const center = (Math.min(...values) + Math.max(...values)) / 2;
        expect(Math.abs(center - (target[axis] + 6))).toBeLessThan(1);
      }
    });

    it('keeps every stroke off the control it marks, small or wide', () => {
      for (const r of [SMALL, WIDE, rect]) {
        for (const id of ['g1', 'g2', 'g3', 'g17', 'x']) {
          const { container } = mount(inked(id, r));
          for (const k of ['box', 'ring', 'arrow', 'pointer']) {
            const inside = marks(container, k).flat()
              .filter((p) => p.x > r.x && p.x < r.x + r.width && p.y > r.y && p.y < r.y + r.height);
            expect(inside, `${k} ${id} ${r.width}x${r.height}`).toEqual([]);
          }
          cleanup();
        }
      }
    });

    it('draws in along the stroke, and at once when the system reduces motion', () => {
      const frames: FrameRequestCallback[] = [];
      vi.spyOn(performance, 'now').mockReturnValue(1000);
      vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => frames.push(run));
      const moving = mount(inked('a', rect));
      expect(moving.container.querySelectorAll('mask').length).toBeGreaterThan(0);
      const paths = ['box', 'ring', 'arrow'].map(k => kind(moving.container, k)!.querySelector<SVGPathElement>('mask path')!);
      for (const path of paths) expect(path.getAttribute('stroke-dashoffset')).toBe('1');
      for (const paint of frames.splice(0)) paint(1090);
      for (const path of paths) {
        expect(Number(path.style.strokeDashoffset)).toBeGreaterThan(0);
        expect(Number(path.style.strokeDashoffset)).toBeLessThan(1);
      }
      for (const paint of frames.splice(0)) paint(1320);
      for (const path of paths) expect(path.style.strokeDashoffset).toBe('0');
      cleanup();
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), media: q, addEventListener: () => {}, removeEventListener: () => {} }));
      const calm = mount(inked('a', rect));
      expect(calm.container.querySelectorAll('mask, [mask]')).toHaveLength(0);
      expect(calm.container.querySelectorAll('[class*="draw"], [class*="fly"], [class*="fade"], [class*="splat"]')).toHaveLength(0);
    });

    it('keeps a wide row\'s ring short of its label and of the drop beside it', () => {
      const row = { x: 200, y: 300, width: 400, height: 24 };
      for (const id of ['g1', 'g2', 'g3', 'x']) {
        const { container } = mount({ style: INK, annotations: [
          { id, kind: 'ring', rect: row, text: '合计', drawMs: 300 },
          { id: `${id}-p`, kind: 'pointer', rect: row, from: { x: 1000, y: row.y + row.height / 2 }, drawMs: 300 },
        ] });
        const ringRight = Math.max(...marks(container, 'ring').flat().map((p) => p.x));
        expect(Number.parseFloat(screen.getByText('合计').style.left), id).toBeGreaterThan(ringRight);
        expect(Math.min(...marks(container, 'pointer').flat().map((p) => p.x)), id).toBeGreaterThan(ringRight);
        cleanup();
      }
    });

    it('rings a square control as it did', () => {
      // At the page's origin its outline reads the same wherever the group puts it.
      const { container } = mount({ style: INK, annotations: [{ id: 'sq', kind: 'ring', rect: { x: 0, y: 0, width: 100, height: 100 }, drawMs: 300 }] });
      expect(digest(container, 'ring')).toMatchInlineSnapshot(`
        {
          "hash": "e93552cb",
          "length": 10320,
        }
      `);
    });

    it('draws a colour the brush art cannot take at once, and a drop only once the art is in', () => {
      setRenderer(undefined);
      const paint = vi.fn(() => false);
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never);
      const plain = mount({ style: { stroke: 'ink', color: 'black' }, annotations: [{ id: 'n', kind: 'box', rect, drawMs: 300 }] });
      expect(strokes(plain.container, 'box').length).toBeGreaterThan(0);
      cleanup();
      const { container } = mount({ style: INK, annotations: [{ id: 'p', kind: 'pointer', rect, from: { x: 900, y: 40 }, drawMs: 300 }] });
      expect(kind(container, 'pointer')!.childElementCount).toBe(0);
      setRenderer({ paint });
      expect(kind(container, 'pointer')!.querySelector('[data-brush="textured"]')).toBeTruthy();
      expect(kind(container, 'pointer')!.querySelector('[class*="splat"]')).toBeNull();
      // Every draw-in starts at 0 ms: one start is one draw.
      expect(paint.mock.calls.filter((c: unknown[]) => c[5] === 0)).toHaveLength(1);
    });

    it('moves a mark with its window without drawing it in again', () => {
      const box = { id: 'w', kind: 'box', rect, drawMs: 300 } as const;
      const moved = { style: INK, annotations: [{ ...box, rect: { ...rect, x: rect.x + 40 } }] };
      const plain = mount({ style: INK, annotations: [box] });
      const before = strokes(plain.container, 'box'), at = offset(plain.container, 'box');
      plain.show(moved);
      expect(strokes(plain.container, 'box')).toEqual(before);
      expect(offset(plain.container, 'box')).toEqual({ x: at!.x + 40, y: at!.y });
      cleanup();
      const paint = vi.fn(() => false);
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never);
      setRenderer({ paint });
      const textured = mount({ style: INK, annotations: [box] });
      const canvas = textured.container.querySelector('canvas');
      expect(canvas).toBeTruthy();
      textured.show(moved);
      expect(textured.container.querySelector('canvas')).toBe(canvas);
      expect(paint.mock.calls.filter((c: unknown[]) => c[5] === 0)).toHaveLength(1);
    });
  });

  it('lifts a short dry stroke off to a point as a full stroke does', () => {
    let bound: unknown;
    const strips: { tex: unknown; data: Float32Array }[] = [];
    const fake: Record<string, unknown> = {
      canvas: { width: 0, height: 0 },
      getProgramParameter: () => true,
      bindTexture: (_: number, t: unknown) => { bound = t; },
      bufferData: (_: number, data: Float32Array) => { strips.push({ tex: bound, data }); },
    };
    const gl = new Proxy(fake, { get: (o, k: string) => (k in o ? o[k] : () => ({})) }) as unknown as WebGL2RenderingContext;
    const texture = (tex: string, vh: number, ut: number) => ({ tex, width: 1024, height: 256, u0: 0.05, uh: 0.2, ut, u1: 0.95, vc: 0.5, vh });
    const renderer = new InkRenderer(gl, texture('dry', 0.3, 0.48) as never, texture('full', 0.48, 0.84) as never, 'splats' as never);
    const target = { canvas: { width: 100, height: 100 }, clearRect: () => {}, drawImage: () => {} } as unknown as CanvasRenderingContext2D;
    const line = Array.from({ length: 21 }, (_, i) => ({ x: 10 + i * 2, y: 50 }));
    /** The body strip's width and texture position at each point of `line` drawn `dry`. */
    const body = (dry: number) => {
      strips.length = 0;
      renderer.paint(target, { x: 0, y: 0, width: 100, height: 100 }, [{ line, w: line.map(() => 6), dry, at: 0, span: 1 }], [], [0, 0, 0], 0, 0, false);
      const s = strips[1]!;
      return line.map((_, i) => ({ w: Math.round(Math.abs(s.data[i * 12 + 7]! - s.data[i * 12 + 1]!) * 100) / 100, u: Math.round(s.data[i * 12 + 2]! * 1000) / 1000 }));
    };
    const full = body(1), shortDry = body(0.8);
    expect(full.at(-1)!.w).toBeLessThan(full[0]!.w / 2);
    expect(shortDry).toEqual(full);
  });

  it('animates the lines in, and draws them at once when the system reduces motion', () => {
    const moving = mount();
    expect(kind(moving.container, 'box')?.querySelector('rect')?.getAttribute('class')).toMatch(/draw/);
    expect(kind(moving.container, 'pointer')?.querySelector('g')?.getAttribute('class')).toMatch(/fly/);
    expect(screen.getByText('保存按钮').getAttribute('class')).toMatch(/fade/);
    cleanup();
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), media: q, addEventListener: () => {}, removeEventListener: () => {} }));
    const calm = mount();
    const animated = calm.container.querySelectorAll('[class*="draw"], [class*="fly"], [class*="fade"]');
    expect(animated).toHaveLength(0);
  });
});
