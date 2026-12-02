// ui/game ExitKey: the menu bar popover's 退出, a small capsule key with the power mark.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExitKey } from '../../src/ui/game';

afterEach(cleanup);

describe('ExitKey', () => {
  it('is a button named by its label, with the power mark hidden from screen readers', () => {
    const onClick = vi.fn();
    render(<ExitKey onClick={onClick} />);
    const key = screen.getByRole('button', { name: '退出' });
    expect(key.closest('[data-stub="ExitKey"]')).not.toBeNull();
    expect(key.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    fireEvent.click(key);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('takes another label for screen readers and its text', () => {
    render(<ExitKey label="退出 Agentic Complex" onClick={() => {}} />);
    expect(screen.getByRole('button', { name: '退出 Agentic Complex' }).textContent).toBe('退出 Agentic Complex');
  });
});
