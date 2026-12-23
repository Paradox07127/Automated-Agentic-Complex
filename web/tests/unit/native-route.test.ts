import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createAppRouter } from '../../src/shell/router';

afterEach(() => {
  delete window.agenticComplex;
  window.location.hash = '';
});

it('a route the shell sends opens in the main window', () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  let send: (route: string) => void = () => {};
  vi.spyOn(window.agenticComplex.window, 'onRoute').mockImplementation((cb) => ((send = cb), () => {}));
  const router = createAppRouter();
  send('/chat?conv=c%261');
  expect(router.history.location.pathname).toBe('/chat');
  expect(new URLSearchParams(router.history.location.search).get('conv')).toBe('c&1');
});
