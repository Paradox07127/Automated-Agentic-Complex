import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApprovalCard } from '../../src/features/approval';
import { APPROVALS, pick } from '../../src/mock/fixtures';
import { A1, A2 } from '../../src/mock/fixtures/ids';

// jsdom lays nothing out: every box is taller than it shows.
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(52);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('a command that overflows two lines opens in place with 全部 N 行', () => {
  render(<ApprovalCard approval={{ ...pick(APPROVALS, A2), cmd: 'x '.repeat(200) }} />);
  const more = screen.getByRole('button', { name: /^全部 \d+ 行$/ });
  expect(more.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(more);
  expect(screen.getByRole('button', { name: '收起' }).getAttribute('aria-expanded')).toBe('true');
});

it('a command agentd cut short says so with its length and has no 全部 N 行', () => {
  const { container } = render(<ApprovalCard approval={pick(APPROVALS, A1)} />);
  expect(screen.queryByRole('button', { name: /^全部 \d+ 行$/ })).toBeNull();
  expect(container.textContent).toMatch(/命令已截断：原长 212 字符/);
});
