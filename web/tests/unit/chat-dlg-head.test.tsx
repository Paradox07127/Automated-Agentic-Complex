import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DlgHead } from '../../src/pages/chat/DlgHead';

afterEach(cleanup);

describe('the dialog title strip', () => {
  it('writes her state after the topic name, where the game puts the signature, over a line drawing that carries no colour block', () => {
    const { container, rerender } = render(<DlgHead title="周报整理" state="speaking" menu={[]} />);
    const state = () => container.querySelector('[data-head-state]');
    expect(state()?.textContent).toBe('发言中');
    expect(container.querySelector('svg')?.closest('[aria-hidden="true"]')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
    rerender(<DlgHead title="周报整理" state="waiting" menu={[]} />);
    expect(state()?.textContent).toBe('待回答');
    rerender(<DlgHead title="周报整理" state="thinking" menu={[]} />);
    expect(state()?.textContent).toBe('思考中');
  });

  it('opens the topic menu from its ⋯ key', () => {
    const pin = vi.fn();
    render(<DlgHead title="周报整理" state="idle" menu={[{ kind: 'item', label: '置顶', onSelect: pin }]} />);
    fireEvent.click(screen.getByRole('button', { name: '管理「周报整理」' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /置顶/ }));
    expect(pin).toHaveBeenCalledTimes(1);
  });
});
