/** DOM APIs Electron's Chromium has and jsdom lacks; product code calls them unguarded. Tests may override each. */
import { beforeEach } from 'vitest';

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// Some tests delete a stub in afterEach; put it back before the next test. Node-environment files have no DOM.
beforeEach(() => {
  if (typeof Element === 'undefined') return;
  globalThis.ResizeObserver ??= StubResizeObserver as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => undefined;
  Element.prototype.setPointerCapture ??= () => undefined;
});
