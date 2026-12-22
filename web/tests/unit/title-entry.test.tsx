import { act, screen } from '@testing-library/react';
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
  window.location.hash = '';
  document.body.replaceChildren();
});

it("the switch title's page shows both names without a bridge", async () => {
  window.location.hash = '#/title?name=%E4%BD%A9%E4%B8%BD%E5%8D%A1&en=Pelica';
  document.body.innerHTML = '<div id="root"></div>';
  await act(async () => {
    await import('../../src/stack');
  });
  expect(await screen.findByText('佩丽卡')).toBeTruthy();
  expect(screen.getByText('Pelica')).toBeTruthy();
});
