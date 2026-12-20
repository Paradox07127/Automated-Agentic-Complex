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
});
