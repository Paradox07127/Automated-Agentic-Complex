import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { ResizeRoot } from '../../src/surfaces/desktop/ResizeRoot';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

function mount() {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  vi.spyOn(bridge.resize, 'onState').mockImplementation((cb) => {
    cb({ frame: { x: 300, y: 300, width: 120, height: 200 }, scale: 1, ground: 40, minGround: -200, maxPercent: 200 });
    return () => {};
  });
  window.agenticComplex = bridge;
  render(<ResizeRoot />);
  return { act: vi.spyOn(bridge.resize, 'act'), set: vi.spyOn(bridge.resize, 'set') };
}

it('a typed size is kept in 50–200, says when it took the limit, and does not finish the overlay', () => {
  const calls = mount();
  const box = screen.getByRole('spinbutton', { name: '角色大小' });
  for (const text of ['10', '137', 'abc', '250']) {
    act(() => box.focus());
    fireEvent.change(box, { target: { value: text } });
    fireEvent.keyDown(box, { key: 'Enter' });
  }
  expect(calls.set.mock.calls).toEqual([[0.5], [1.37], [2]]);
  expect(screen.getByRole('status').textContent).toBe('角色大小最大为 200%，已按上限取值');
  expect(calls.act).not.toHaveBeenCalled();
});

it('Esc in a box with a typed size puts the size back; the next one leaves', () => {
  const calls = mount();
  const box = screen.getByRole<HTMLInputElement>('spinbutton', { name: '角色大小' });
  fireEvent.change(box, { target: { value: '137' } });
  fireEvent.keyDown(box, { key: 'Escape', isComposing: true });
  expect(box.value).toBe('137');
  fireEvent.keyDown(box, { key: 'Escape' });
  expect(box.value).toBe('100');
  expect(calls.act).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: 'Escape' });
  expect(calls.act.mock.calls).toEqual([['cancel']]);
  expect(calls.set).not.toHaveBeenCalled();
});

it('Esc and 取消 leave without saving, back to the size before this session', () => {
  const calls = mount();
  fireEvent.keyDown(window, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(calls.act.mock.calls).toEqual([['cancel'], ['cancel']]);
});
