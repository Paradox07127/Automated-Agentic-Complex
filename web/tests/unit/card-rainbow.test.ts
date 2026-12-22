import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CardFaces, CardStyle } from '../../src/bridge';

// The rainbow layer's shared WebGL2 context and texture cache, on a stand-in context that takes every call.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

const FACES = { rankColor: { spades: [0, 0, 0, 1] } } as unknown as CardFaces;
const LOOK = {
  face: 'face.png', back: 'back.png', tint: [1, 1, 1, 1],
  rainbow: { noise: null, lut: 'lut.png', tint: [1, 1, 1], lutST: [1, 1, 0, 0], noiseST: [1, 1, 0, 0], flow: 0, intensity: 1, affectBase: 1, affectEmissive: 1 },
} as unknown as CardStyle;

/** OffscreenCanvas whose context answers every call; `canvases` holds each one made, to fire its events. */
function stubGl() {
  const gl = new Proxy({}, { get: (_, key) => (key === 'canvas' ? canvases.at(-1) : () => ({})) });
  const canvases: EventTarget[] = [];
  vi.stubGlobal('OffscreenCanvas', class extends EventTarget {
    width = 1;
    height = 1;
    constructor() {
      super();
      canvases.push(this);
    }
    getContext() {
      return gl;
    }
  });
  vi.stubGlobal('createImageBitmap', async () => ({ close() {} }));
  return canvases;
}

async function mountCard() {
  const { useCardRainbow } = await import('../../src/surfaces/desktop/cards/cardRainbow');
  const canvas = document.createElement('canvas');
  return renderHook(() => useCardRainbow({ current: canvas }, FACES, LOOK));
}

describe('the card rainbow', () => {
  it('fetches a texture again after a failed load, and makes a new context once the old one is lost', async () => {
    const canvases = stubGl();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetched: string[] = [];
    let down = true;
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(url);
      return url === 'lut.png' && down ? new Response(null, { status: 503 }) : new Response(new Blob(['x']));
    });
    const first = await mountCard();
    await waitFor(() => expect(fetched).toContain('lut.png'));
    first.unmount();
    down = false;
    const second = await mountCard();
    await waitFor(() => expect(fetched.filter((u) => u === 'lut.png')).toHaveLength(2));
    second.unmount();
    expect(canvases).toHaveLength(1);
    canvases[0]!.dispatchEvent(new Event('webglcontextlost'));
    (await mountCard()).unmount();
    expect(canvases).toHaveLength(2);
  });
});
