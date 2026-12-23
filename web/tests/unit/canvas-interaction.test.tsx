import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Canvas } from '../../src/ui/canvas';

afterEach(cleanup);

it('keeps a node drag on its own pointer while a second finger presses elsewhere, and saves the move once without selecting', () => {
  const onMove = vi.fn();
  const onView = vi.fn();
  const onSelect = vi.fn();
  render(<Canvas label="画布" nodes={[{ id: 'a', x: 0, y: 0, w: 100, h: 40, label: '节点 a' }]} view={{ x: 0, y: 0, zoom: 1 }} onView={onView} selected={null} onSelect={onSelect} onMove={onMove} onArrange={() => {}} legend={[]} ground="dots" />);
  const a = screen.getByRole('button', { name: '节点 a' });
  const root = screen.getByRole('group', { name: '画布' });
  fireEvent.pointerDown(a, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(a, { pointerId: 1, clientX: 70, clientY: 50 });
  fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientX: 400, clientY: 400 });
  fireEvent.pointerMove(root, { pointerId: 2, clientX: 450, clientY: 420 });
  fireEvent.pointerUp(root, { pointerId: 2, clientX: 450, clientY: 420 });
  expect(onMove).not.toHaveBeenCalled();
  fireEvent.pointerUp(a, { pointerId: 1, clientX: 70, clientY: 50 });
  fireEvent.click(a);
  expect(onMove).toHaveBeenCalledExactlyOnceWith({ a: { x: 60, y: 40 } });
  expect(onView).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
});
