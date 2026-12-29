import { screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { stubMatchMedia } from './mediaStub';

// The shell gives `stack.html#/title` no bridge, and the app's build has no fake one: getBridge() throws there.
vi.mock('../../src/bridge', () => ({
  loadFakeBridge: async () => {},
  getBridge: () => {
    throw new Error('no window.agenticComplex');
  },
}));

stubMatchMedia();
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.location.hash = '';
  document.body.replaceChildren();
});

it("the switch title's page shows both names without a bridge and without a wait once its code is there", async () => {
  window.location.hash = '#/title?name=%E4%BD%A9%E4%B8%BD%E5%8D%A1&en=Pelica';
  document.body.innerHTML = '<div id="root"></div>';
  // React holds back what replaces a Suspense fallback for 300 ms by such a timer, which never runs here.
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  await import('../../src/stack');
  for (let i = 0; i < 100 && !screen.queryByText('佩丽卡'); i += 1) await new Promise((resolve) => setImmediate(resolve));
  expect(screen.getByText('佩丽卡')).toBeTruthy();
  expect(screen.getByText('Pelica')).toBeTruthy();
});
