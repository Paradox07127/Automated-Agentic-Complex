import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Toast } from '../../src/ui/Toast';

afterEach(cleanup);

it('an action runs once, however often it is pressed while the toast leaves', () => {
  const onClick = vi.fn();
  render(<Toast message="已暂停" action={{ label: '继续', onClick }} />);
  const button = screen.getByRole('button', { name: '继续' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(onClick).toHaveBeenCalledTimes(1);
});
