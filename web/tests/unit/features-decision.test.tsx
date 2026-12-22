import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalCard } from '../../src/features/approval';
import { APPROVALS, pick } from '../../src/mock/fixtures';
import { A1, A2 } from '../../src/mock/fixtures/ids';

afterEach(cleanup);

describe('ApprovalCard', () => {
  it('opens a command that overflows two lines in place with 全部 N 行', () => {
    // jsdom lays nothing out: report every box as taller than it shows.
    const sh = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(200);
    const ch = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(52);
    try {
      const { container } = render(<ApprovalCard approval={{ ...pick(APPROVALS, A2), cmd: 'x '.repeat(200) }} />);
      const more = screen.getByRole('button', { name: /^全部 \d+ 行$/ });
      expect(more.getAttribute('aria-expanded')).toBe('false');
      const code = container.querySelector('[data-stub="CmdBlock"] pre') as HTMLElement;
      expect(code.hasAttribute('data-full')).toBe(false);
      fireEvent.click(more);
      expect(screen.getByRole('button', { name: '收起' }).getAttribute('aria-expanded')).toBe('true');
      expect(code.hasAttribute('data-full')).toBe(true);
    } finally {
      sh.mockRestore();
      ch.mockRestore();
    }
  });

  it('shows a command agentd cut short in full with its length and no 全部 N 行', () => {
    const sh = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(200);
    const ch = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(52);
    try {
      const { container } = render(<ApprovalCard approval={pick(APPROVALS, A1)} />);
      expect(screen.queryByRole('button', { name: /^全部 \d+ 行$/ })).toBeNull();
      expect(container.querySelector('[data-stub="CmdBlock"] pre')?.hasAttribute('data-full')).toBe(true);
      expect(container.textContent).toMatch(/命令已截断：原长 212 字符/);
    } finally {
      sh.mockRestore();
      ch.mockRestore();
    }
  });
});
