import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadKit } from '../../src/ui/kit/sprites';

// The app's pages run under `connect-src 'none'`: every fetch fails there, while images load.
describe('loadKit inside the app', () => {
  afterEach(() => {
    delete document.documentElement.dataset.kit;
    delete (window as { agenticComplex?: unknown }).agenticComplex;
    vi.unstubAllGlobals();
  });

  const app = (sprite: 'load' | 'error') => {
    (window as { agenticComplex?: unknown }).agenticComplex = {};
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
    vi.stubGlobal(
      'Image',
      class {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_: string) {
          queueMicrotask(() => (sprite === 'load' ? this.onload?.() : this.onerror?.()));
        }
      },
    );
  };

  it('turns the kit on when its sprite loads, though the page may not fetch', async () => {
    app('load');
    await loadKit();
    expect(document.documentElement.dataset.kit).toBe('');
  });

  it('leaves the kit off when the app carries no sprites', async () => {
    app('error');
    await loadKit();
    expect(document.documentElement.dataset.kit).toBeUndefined();
  });
});
