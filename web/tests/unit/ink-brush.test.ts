import { afterEach, describe, expect, it, vi } from 'vitest';

// The shared WebGL2 ink renderer: once its context is lost it is dropped, so the next caller loads one on a new canvas.

/** A WebGL2 context whose calls all succeed. */
const fakeGl = (canvas: FakeCanvas) =>
  new Proxy({ canvas, getProgramParameter: () => true } as Record<string | symbol, unknown>, {
    get: (o, k) => (k in o ? o[k] : () => ({})),
  });

class FakeCanvas extends EventTarget {
  width: number;
  height: number;
  constructor(w: number, h: number) {
    super();
    this.width = w;
    this.height = h;
  }
  getContext() {
    return fakeGl(this);
  }
}

class FakeImage {
  width = 64;
  height = 64;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_: string) {
    queueMicrotask(() => this.onload?.());
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('ink renderer', () => {
  it('drops the renderer whose WebGL context was lost', async () => {
    const canvases: FakeCanvas[] = [];
    vi.stubGlobal('OffscreenCanvas', class extends FakeCanvas {
      constructor(w: number, h: number) {
        super(w, h);
        canvases.push(this);
      }
    });
    vi.stubGlobal('Image', FakeImage);
    const ink = await import('../../src/surfaces/desktop/inkBrush');
    expect(ink.inkRendererNow()).toBeUndefined();
    await vi.waitFor(() => expect(ink.inkRendererNow()).toBeTruthy());
    const first = ink.inkRendererNow();
    canvases[0]!.dispatchEvent(new Event('webglcontextlost'));
    expect(ink.inkRendererNow()).not.toBe(first);
    await vi.waitFor(() => expect(ink.inkRendererNow()).toBeTruthy());
    expect(ink.inkRendererNow()).not.toBe(first);
    expect(canvases).toHaveLength(2);
  });
});
