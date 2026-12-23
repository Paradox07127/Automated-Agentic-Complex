import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ActionProgress } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { Transport } from '../../src/features/character/Transport';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { CHARACTER_LOOKS } from '../../src/mock/fixtures';
import { Operator } from '../../src/pages/character/Operator';
import { pageProps } from './operatorPage';
import { WithQuery } from './withQuery';

const noop = () => {};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

it('a click on the bar seeks there; a drag seeks once, where it is let go', () => {
  // The bar: 200 px wide from x 100.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 200, 8));
  const onControl = vi.fn();
  render(<Transport progress={{ id: 'mmd_a', tS: 10, durationS: 100, paused: false }} onControl={onControl} />);
  const bar = screen.getByRole('slider', { name: '播放进度' });
  fireEvent.pointerDown(bar, { clientX: 150, pointerId: 1, button: 0 });
  fireEvent.pointerUp(bar, { clientX: 150, pointerId: 1, button: 0 });
  fireEvent.pointerDown(bar, { clientX: 120, pointerId: 1, button: 0 });
  fireEvent.pointerMove(bar, { clientX: 260, pointerId: 1 });
  expect(screen.getByRole('group', { name: '播放器' }).textContent).toContain('1:20 / 1:40');
  fireEvent.pointerUp(bar, { clientX: 400, pointerId: 1, button: 0 });
  expect(onControl.mock.calls).toEqual([['seek', 25], ['seek', 100]]);
});

it('the character page shows the player of a motion on the desktop while she reports it, and a paused one goes on', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const listeners = new Set<(p: ActionProgress | null) => void>();
  vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => (listeners.add(cb), () => void listeners.delete(cb)));
  vi.spyOn(bridge.avatar, 'playAction').mockResolvedValue();
  const control = vi.spyOn(bridge.avatar, 'controlAction').mockResolvedValue();
  const push = (p: ActionProgress | null) => act(async () => listeners.forEach((l) => l(p)));
  const player = () => screen.queryByRole('group', { name: '播放器' });
  render(
    <Operator
      {...pageProps}
      roster={[{ id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: CHARACTER_LOOKS.si ?? [] }]}
      current="si"
      sw={{ state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop }}
      offline={false}
      backoff={null}
      onRestart={noop}
      actions={MOTIONS}
      motionsError={null}
      onRetryMotions={noop}
      charState={STATE_WITH_CAUSES}
      toast={noop}
    />,
    { wrapper: WithQuery },
  );
  await act(async () => void fireEvent.click(screen.getByRole('grid', { name: '全部动作' }).querySelector('[data-motion="nod"] button')!));
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: /桌面预览/ })));
  await push({ id: 'nod', tS: 0.5, durationS: 1.2, paused: true });
  await act(async () => void fireEvent.click(within(player()!).getByRole('button', { name: '继续' })));
  expect(control).toHaveBeenCalledWith('resume', undefined);
  await push(null);
  expect(player()).toBeNull();
});
