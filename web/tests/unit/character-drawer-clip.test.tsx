// 角色页窄窗抽屉：点亮着的竖栏格先在面板上播 charRightOut，播完才收起；再点展开时播 charRightIn。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { gameClips } from '../../src/design/gameClips.generated';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';

vi.mock('../../src/ui/fx/motion', async (orig) => ({ ...(await orig<typeof import('../../src/ui/fx/motion')>()), fxCalm: () => false }));

interface Run {
  el: Element;
  duration: number;
  end: () => void;
}
let runs: Run[] = [];

/** A clip run on the drawer panel, told by its duration. */
const onPanel = (clip: { duration: number }) => runs.filter((r) => r.el.matches('[data-switch="panel"]') && r.duration === clip.duration);

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: false });
  runs = [];
  Element.prototype.animate = function (this: Element, _kf: Keyframe[] | PropertyIndexedKeyframes | null, o?: number | KeyframeAnimationOptions) {
    let end = () => {};
    const finished = new Promise<void>((r) => (end = r));
    const duration = typeof o === 'number' ? o : Number(o?.duration ?? 0);
    const a = { finished, cancel: () => end(), play: () => {}, pause: () => {}, finish: () => end(), commitStyles: () => {}, currentTime: 0, playbackRate: 1, playState: 'running' };
    runs.push({ el: this, duration, end });
    return a as unknown as Animation;
  };
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  delete (Element.prototype as Partial<Element>).animate;
});

describe('角色页 · 抽屉动画', () => {
  it('the lit cell plays charRightOut on the panel and closes once it ends; opening plays charRightIn', async () => {
    const root = createRootRoute({ component: CharacterPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?pane=motion'] }) });
    setNavRouter(router);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('tabpanel');
    const op = () => document.querySelector('[data-view="operator"]')!;
    const cell = () => within(screen.getByRole('navigation', { name: '角色分区' })).getByRole('button', { name: /动作/ });

    await act(async () => void fireEvent.click(cell()));
    const out = onPanel(gameClips.charRightOut);
    expect(out.length).toBeGreaterThan(0);
    expect(op().hasAttribute('data-drawer')).toBe(false);
    await act(async () => {
      for (const r of out) r.end();
    });
    expect(op().getAttribute('data-drawer')).toBe('closed');

    const before = onPanel(gameClips.charRightIn).length;
    await act(async () => void fireEvent.click(cell()));
    expect(op().hasAttribute('data-drawer')).toBe(false);
    expect(onPanel(gameClips.charRightIn).length).toBeGreaterThan(before);
  });
});
