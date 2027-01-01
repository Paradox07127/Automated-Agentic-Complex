import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import type { BarView } from '../../../protocol/ui-bridge/collaboration.mts';
import { CollabBar } from '../../src/surfaces/desktop/CollabBar';

const ACTING: BarView = {
  text: '', rev: 0, status: '✓ 城市', tone: '', dot: '协作中·当前窗口', receiving: true, sending: false, take: null, mic: 'none',
  heard: false, stops: true, escapes: true, card: null, ended: null, step: null, need: null, focus: 0,
};

test('sent words fold the bar again when agentd takes them before the page draws them being sent', () => {
  let show!: (view: BarView) => void;
  window.collaboration = { onView: (fn) => { show = fn; return () => {}; }, act: () => {} };
  render(<CollabBar />);
  act(() => show(ACTING));
  fireEvent.click(screen.getByRole('status'));
  // The pointer stays on the bar, so the timer that folds an empty field does not run.
  fireEvent.pointerEnter(screen.getByRole('textbox').closest('section')!);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '做到哪了' } });
  act(() => {
    show({ ...ACTING, text: '做到哪了', sending: true });
    show({ ...ACTING, rev: 1 });
  });
  expect(screen.queryByRole('textbox')).toBeNull();
});

test('a click decides the card that was on screen, and a press begun on one card never the next', () => {
  let show!: (view: BarView) => void;
  const did = vi.fn(), left = vi.fn();
  window.collaboration = { onView: (fn) => { show = fn; return left; }, act: did };
  const { unmount } = render(<CollabBar />);
  const card = (token: string) => act(() => show({ ...ACTING, card: { token, text: token } }));
  card('a');
  const button = () => document.querySelector('#approve')!, approve = button();
  card('b');
  fireEvent.click(approve);
  fireEvent.click(button());
  expect(did.mock.calls.filter(([a]) => a === 'confirm')).toEqual([['confirm', { token: 'b' }]]);
  unmount();
  expect(left).toHaveBeenCalledOnce();
});
