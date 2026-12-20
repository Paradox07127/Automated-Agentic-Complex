// Shared features: a stopped task offers only what agentd can do.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { StopConfirm } from '../../src/features/task';

afterEach(cleanup);

describe('StopConfirm: what happens after a stop, by task kind', () => {
  const note = () => screen.getByRole('dialog').textContent ?? '';

  it('a mixed selection says both', () => {
    render(<StopConfirm open target={2} resume="some" />);
    expect(note()).toContain('角色任务后续可「继续」，其余任务停止后无法恢复执行');
  });
});
