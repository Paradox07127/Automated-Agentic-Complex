import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorRecordRow } from '../../src/bridge/logs';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { openHelp } from '../../src/features/help';
import { HelpPanel } from '../../src/features/help/HelpPanel';
import { navRoute } from '../../src/shell/nav';

let bridge: ReturnType<typeof createFakeBridge>;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
});

function show(page = 'chat') {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <HelpPanel page={page} />
    </QueryClientProvider>,
  );
  act(() => openHelp());
}

const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

const E = (code: string, at: number): ErrorRecordRow => ({ source: 'agentd', at, component: 'agentd', code, message: `${code} message`, detail: null, turn_id: null, trace_id: null, req: null, count: 1 });

describe('HelpPanel', () => {
  it('closes and jumps to a fix card’s nav target under 排障', async () => {
    vi.spyOn(bridge.logs, 'errors').mockResolvedValue({ records: [E('auth_expired', 10)] });
    show();
    tab('排障');
    fireEvent.click(await screen.findByRole('button', { name: /打开内核设置/ }));
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'kernel', item: 'kcur' })}`);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes and opens first-run setup from 重新运行首次设置 on every tab, with no confirm', async () => {
    const action = vi.spyOn(bridge.app, 'action').mockResolvedValue();
    show();
    for (const name of ['手册', '排障']) {
      tab(name);
      expect(screen.getByRole('button', { name: /重新运行首次设置/ })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('button', { name: /重新运行首次设置/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(action).toHaveBeenCalledWith('open_onboarding'));
    expect(action).toHaveBeenCalledTimes(1);
  });
});
