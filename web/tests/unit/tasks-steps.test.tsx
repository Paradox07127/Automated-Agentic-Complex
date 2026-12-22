import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Steps } from '../../src/pages/tasks/Steps';

afterEach(cleanup);

describe('Steps', () => {
  it('gives a decision that waits outside the plan no step number of its own', () => {
    const steps = [
      { text: '读取日志', status: 'completed' as const, since: null },
      { text: '归纳问题', status: 'pending' as const, since: null },
      { text: '写报告', status: 'pending' as const, since: null },
    ];
    render(<Steps steps={steps} decision={{ title: '要不要发给组长', note: '等你回答一个问题', papers: null }} />);
    const rows = screen.getAllByRole('listitem');
    const asked = rows.find((r) => r.textContent?.includes('要不要发给组长'))!;
    expect(asked.textContent).not.toContain('第 3 步');
    expect(asked.textContent).toContain('待处理');
    expect(rows.filter((r) => r.textContent?.includes('第 3 步'))).toHaveLength(0);
  });
});
