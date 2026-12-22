import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OptionStack } from '../../src/ui/game';

describe('OptionStack presses', () => {
  afterEach(cleanup);

  it('reports a release as an end and a cancelled or lost press as a cancel, once each', () => {
    const onPressEnd = vi.fn();
    render(<OptionStack items={[{ id: 'talk', label: '说话', icon: 'mic' }]} onPick={() => {}} onPressEnd={onPressEnd} />);
    const row = screen.getByRole('button', { name: '说话' });
    fireEvent.pointerDown(row, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(row, { pointerId: 1 });
    fireEvent.lostPointerCapture(row, { pointerId: 1 });
    expect(onPressEnd.mock.calls).toEqual([['talk', 'up']]);
    fireEvent.pointerDown(row, { button: 0, pointerId: 1 });
    fireEvent.pointerCancel(row, { pointerId: 1 });
    fireEvent.lostPointerCapture(row, { pointerId: 1 });
    fireEvent.pointerDown(row, { button: 0, pointerId: 1 });
    fireEvent.lostPointerCapture(row, { pointerId: 1 });
    expect(onPressEnd.mock.calls).toEqual([['talk', 'up'], ['talk', 'cancel'], ['talk', 'cancel']]);
  });

  it('a press the row did not take, released over the next row, leaves the next key press alone', () => {
    const onPick = vi.fn();
    render(<OptionStack items={[{ id: 'talk', label: '说话', icon: 'mic' }, { id: 'look', label: '外观', icon: 'look' }]} onPick={onPick} />);
    const talk = screen.getByRole('button', { name: '说话' });
    const look = screen.getByRole('button', { name: '外观' });
    talk.getBoundingClientRect = () => new DOMRect(0, 0, 100, 40);
    // A right press is not captured: the release lands on the row under the pointer and the click on their parent.
    fireEvent.pointerDown(talk, { button: 2, pointerId: 1 });
    fireEvent.pointerUp(look, { pointerId: 1, clientX: 50, clientY: 60 });
    fireEvent.click(look, { detail: 0 });
    expect(onPick).toHaveBeenCalledWith('look');
  });
});
