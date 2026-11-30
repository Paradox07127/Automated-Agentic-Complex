// OrbitPad: a drag over the disc moves the dot and gives the pair once on release; continuous axes round to their step, stops snap.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrbitPad, type OrbitAxis } from '../../src/ui';

afterEach(cleanup);

const yaw: OrbitAxis = { label: '水平', value: 0, min: -40, max: 40, step: 5, defaultValue: 0 };
const pitch: OrbitAxis = { label: '俯仰', value: 0, min: -20, max: 20, step: 5, defaultValue: 0 };

function draw(over: Partial<Parameters<typeof OrbitPad>[0]> = {}) {
  // Unanswered saves: the dot stays where it was asked to go.
  const onChange = vi.fn(() => new Promise(() => {}));
  render(<OrbitPad label="主光方向" x={yaw} y={pitch} onChange={onChange} {...over} />);
  const ball = screen.getByRole('slider', { name: '主光方向' });
  vi.spyOn(ball, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON: () => ({}) });
  return { ball, onChange };
}

describe('OrbitPad', () => {
  it('gives the dragged pair once on release: right of centre is a larger x, above it a larger y', () => {
    const { ball, onChange } = draw();
    fireEvent.pointerDown(ball, { clientX: 50, clientY: 50, button: 0, pointerId: 1 });
    fireEvent.pointerMove(ball, { clientX: 100, clientY: 50, pointerId: 1 });
    expect(onChange).not.toHaveBeenCalled();
    expect(ball.getAttribute('aria-valuetext')).toBe('水平 40，俯仰 0');
    fireEvent.pointerUp(ball, { clientX: 50, clientY: 0, pointerId: 1 });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(0, 20);
  });

  it('snaps to the stops it is given, steps with the arrow keys and goes home on a double click', () => {
    const { ball, onChange } = draw({ x: { ...yaw, value: 15, stops: [-15, 0, 15] } });
    fireEvent.pointerDown(ball, { clientX: 45, clientY: 50, button: 0, pointerId: 1 });
    fireEvent.pointerUp(ball, { clientX: 45, clientY: 50, pointerId: 1 });
    expect(onChange).toHaveBeenLastCalledWith(0, 0);
    fireEvent.keyDown(ball, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith(-15, 0);
    fireEvent.keyDown(ball, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith(-15, 5);
    fireEvent.doubleClick(ball);
    expect(onChange).toHaveBeenLastCalledWith(0, 0);
  });

  it('steps the arrow keys on the grid the pointer uses and to the next stop by value', () => {
    const onChange = vi.fn();
    const { ball } = draw({ x: { ...yaw, value: 10, min: 0, max: 10, step: 3 }, y: { ...pitch, stops: [0, -15, 15] }, onChange });
    fireEvent.keyDown(ball, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith(9, 0);
    fireEvent.keyDown(ball, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith(10, 15);
  });

  it('takes nothing while disabled', () => {
    const { ball, onChange } = draw({ disabled: true });
    fireEvent.keyDown(ball, { key: 'ArrowRight' });
    fireEvent.doubleClick(ball);
    fireEvent.pointerDown(ball, { clientX: 90, clientY: 50, button: 0, pointerId: 1 });
    fireEvent.pointerUp(ball, { clientX: 90, clientY: 50, pointerId: 1 });
    expect(onChange).not.toHaveBeenCalled();
    expect(ball.getAttribute('aria-disabled')).toBe('true');
  });
});
