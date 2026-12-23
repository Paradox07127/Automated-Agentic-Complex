import { afterEach, expect, it, vi } from 'vitest';

/** A canvas whose WebGL2 context lets every call succeed. */
class FakeCanvas extends EventTarget {
  getContext() {
    return new Proxy({}, { get: () => () => ({}) });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('her ink draws again after the GPU context was lost', async () => {
  const canvases: FakeCanvas[] = [];
  vi.stubGlobal('OffscreenCanvas', class extends FakeCanvas {
    constructor() {
      super();
      canvases.push(this);
    }
  });
  vi.stubGlobal('Image', class { src = ''; width = 64; height = 64; decode = async () => {}; });
  const { inkRendererNow } = await import('../../src/surfaces/desktop/inkBrush');
  const loaded = () => vi.waitFor(() => {
    const ink = inkRendererNow();
    expect(ink).toBeTruthy();
    return ink;
  });
  const first = await loaded();
  canvases[0]!.dispatchEvent(new Event('webglcontextlost'));
  expect(await loaded()).not.toBe(first);
});
