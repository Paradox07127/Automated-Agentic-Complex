/** DOM APIs Electron's Chromium has and jsdom lacks; product code calls them unguarded. Tests may override each. */
import { configure } from '@testing-library/react';
import { beforeEach } from 'vitest';

// findBy and waitFor give up after 1 s of the wall clock, which a slow machine takes to load one page.
configure({ asyncUtilTimeout: 10_000 });

class StubObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// Some tests delete a stub in afterEach; put it back before the next test. Node-environment files have no DOM.
beforeEach(() => {
  if (typeof Element === 'undefined') return;
  globalThis.ResizeObserver ??= StubObserver as unknown as typeof ResizeObserver;
  globalThis.IntersectionObserver ??= StubObserver as unknown as typeof IntersectionObserver;
  Element.prototype.scrollIntoView ??= () => undefined;
  Element.prototype.setPointerCapture ??= () => undefined;
  document.getAnimations ??= () => [];
  // Never idle: code loaded ahead would still be loading when the test's DOM goes.
  globalThis.requestIdleCallback ??= () => 0;
});
