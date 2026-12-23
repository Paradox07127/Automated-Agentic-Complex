import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { toast, ToastHost } from '../../src/shell/toast';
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

it('later notices, and the same failure again, push no unread failure out, and still show', () => {
  render(<ToastHost />);
  const shown = () => screen.queryAllByText(/./, { selector: '[data-g="text"]' }).map((x) => x.textContent);
  act(() => ['没保存', '没发出', '没发出'].forEach((m) => toast(m, { severity: 'danger' })));
  act(() => ['已复制', '已刷新'].forEach((m) => toast(m)));
  expect(shown()).toEqual(['没保存', '没发出', '已刷新']);
  act(() => toast('没删除', { severity: 'danger' }));
  act(() => toast('已复制'));
  expect(shown()).toEqual(['没保存', '没发出', '没删除', '已复制']);
});
