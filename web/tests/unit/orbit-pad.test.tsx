// OrbitPad: a drag over the disc moves the dot and gives the pair once on release; continuous axes round to their step, stops snap.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrbitPad, type OrbitAxis } from '../../src/ui';

afterEach(cleanup);

const yaw: OrbitAxis = { label: '水平', value: 0, min: -40, max: 40, step: 5, defaultValue: 0, format: String };
const pitch: OrbitAxis = { label: '俯仰', value: 0, min: -20, max: 20, step: 5, defaultValue: 0, format: String };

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

  it('a click saves at once, and a double click ends on the default', () => {
    const { ball, onChange } = draw({ x: { ...yaw, value: 20 } });
    const click = () => {
      fireEvent.pointerDown(ball, { clientX: 90, clientY: 50, button: 0, pointerId: 1 });
      fireEvent.pointerUp(ball, { clientX: 90, clientY: 50, pointerId: 1 });
    };
    click();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(30, 0);
    click();
    fireEvent.doubleClick(ball);
    expect(onChange).toHaveBeenLastCalledWith(0, 0);
    expect(ball.getAttribute('aria-valuetext')).toBe('水平 0，俯仰 0');
  });

  it('a drag belongs to its own pointer: another one, or an arrow key, neither moves nor ends it', () => {
    const { ball, onChange } = draw();
    fireEvent.pointerDown(ball, { clientX: 50, clientY: 50, button: 0, pointerId: 1 });
    fireEvent.pointerDown(ball, { clientX: 0, clientY: 50, button: 0, pointerId: 2 });
    fireEvent.pointerMove(ball, { clientX: 0, clientY: 50, pointerId: 2 });
    fireEvent.pointerUp(ball, { clientX: 0, clientY: 50, pointerId: 2 });
    fireEvent.keyDown(ball, { key: 'ArrowRight' });
    expect(onChange).not.toHaveBeenCalled();
    expect(ball.getAttribute('aria-valuetext')).toBe('水平 0，俯仰 0');
    fireEvent.pointerUp(ball, { clientX: 100, clientY: 50, pointerId: 1 });
    expect(onChange).toHaveBeenCalledExactlyOnceWith(40, 0);
  });

  it('a drag whose pointer is taken away goes back to where it began, and a later hover does not move it', () => {
    const onDrag = vi.fn();
    const { ball, onChange } = draw({ onDrag });
    fireEvent.pointerDown(ball, { clientX: 100, clientY: 50, button: 0, pointerId: 1 });
    fireEvent.lostPointerCapture(ball, { pointerId: 1 });
    expect(onDrag).toHaveBeenLastCalledWith(0, 0);
    fireEvent.pointerMove(ball, { clientX: 0, clientY: 50, pointerId: 1 });
    expect(ball.getAttribute('aria-valuetext')).toBe('水平 0，俯仰 0');
    expect(onChange).not.toHaveBeenCalled();
  });
});
