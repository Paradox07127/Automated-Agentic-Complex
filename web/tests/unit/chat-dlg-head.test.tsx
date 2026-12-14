import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DlgHead } from '../../src/pages/chat/DlgHead';

afterEach(cleanup);

describe('the dialog title strip', () => {
  it('names her state in the cyan block', () => {
    const { rerender } = render(<DlgHead title="周报整理" state="speaking" menu={[]} />);
    expect(screen.getByRole('img', { name: '说话中' })).toBeTruthy();
    rerender(<DlgHead title="周报整理" state="waiting" menu={[]} />);
    expect(screen.getByRole('img', { name: '待回答' })).toBeTruthy();
    rerender(<DlgHead title="周报整理" state="thinking" menu={[]} />);
    expect(screen.getByRole('img', { name: '思考中' })).toBeTruthy();
  });

  it('opens the topic menu from its ⋯ key', () => {
    const pin = vi.fn();
    render(<DlgHead title="周报整理" state="idle" menu={[{ kind: 'item', label: '置顶', onSelect: pin }]} />);
    fireEvent.click(screen.getByRole('button', { name: '管理「周报整理」' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /置顶/ }));
    expect(pin).toHaveBeenCalledTimes(1);
  });
});
