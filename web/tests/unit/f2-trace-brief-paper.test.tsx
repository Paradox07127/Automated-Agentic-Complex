// Row hands its click to the page with the modifier keys and takes a hover tip; decision papers wear the shared tape;
// the run record marks results with StatusLamp; the brief's star is the star icon.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { DiagPage } from '../../src/pages/diag/Page';
import { Row } from '../../src/ui/Row';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => pluginsOn());
afterEach(() => {
  pluginsReset();
  cleanup();
  localStorage.clear();
});

function mount(search: string) {
  const root = createRootRoute({ component: DiagPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${/tab=/.test(search) ? '' : '&tab=turns'}${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

describe('Row click event and tip', () => {
  it('hands the click event to onClick, so the page can read ⌥', () => {
    const onClick = vi.fn();
    render(<Row title="后台服务" onClick={onClick} />);
    fireEvent.click(screen.getByRole('button'), { altKey: true });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick.mock.calls[0]![0].altKey).toBe(true);
  });

  it('hands the key event on Enter', () => {
    const onClick = vi.fn();
    render(<Row title="后台服务" onClick={onClick} />);
    fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter', altKey: true });
    expect(onClick.mock.calls[0]![0].altKey).toBe(true);
  });

  it('shows tip on hover, and the disabled reason over it when disabled', () => {
    const { rerender } = render(<Row title="后台服务" tip="agentd.log" />);
    expect(screen.getByRole('button').getAttribute('title')).toBe('agentd.log');
    rerender(<Row title="后台服务" tip="agentd.log" disabled disabledReason="读不到" />);
    expect(screen.getByRole('button').getAttribute('title')).toBe('读不到');
  });
});

describe('运行记录 logs: ⌥ on a source row', () => {
  it('⌥ click shows only that source; the row tip names its file', async () => {
    mount('&tab=logs');
    const log = await screen.findByRole('log', { name: '日志行' });
    await waitFor(() => expect(log.textContent).toContain('ritual settle failed'));
    const rail = screen.getByRole('complementary', { name: '来源' });
    const rows = within(rail).getAllByRole('button').filter((b) => b.getAttribute('data-stub') === 'Row');
    const agentd = rows.find((r) => r.textContent?.includes('后台服务'))!;
    expect(agentd.getAttribute('title')).toMatch(/\.log|agentd/);
    expect(agentd.getAttribute('title')).toContain('⌥');
    fireEvent.click(agentd, { altKey: true });
    await waitFor(() => expect([...log.querySelectorAll('[data-key]')].every((l) => l.getAttribute('data-key')!.startsWith('agentd:'))).toBe(true));
    expect(rows.filter((r) => r.getAttribute('aria-pressed') === 'true')).toEqual([agentd]);
  });
});
