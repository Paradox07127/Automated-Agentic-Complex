import { afterEach, expect, it, vi } from 'vitest';
import { loadKit } from '../../src/ui/kit/sprites';

afterEach(() => {
  delete document.documentElement.dataset.kit;
  delete (window as { agenticComplex?: unknown }).agenticComplex;
  vi.unstubAllGlobals();
});

it('draws with the game sprites once one loads, though the page may not fetch', async () => {
  (window as { agenticComplex?: unknown }).agenticComplex = {};
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
  vi.stubGlobal(
    'Image',
    class {
      onload = () => {};
      set src(_: string) {
        queueMicrotask(() => this.onload());
      }
    },
  );
  await loadKit();
  expect(document.documentElement.dataset.kit).toBe('');
});
