/** DOM APIs Electron's Chromium has and jsdom lacks; product code calls them unguarded. Tests may override each. */
import { beforeEach } from 'vitest';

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
