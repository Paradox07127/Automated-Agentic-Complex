import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { routes as settingsRoutes } from '../../src/mock/settings';
import { runtimeView, type RuntimeView } from '../../src/pages/settings/ctx';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

async function loggedOutRuntime(): Promise<RuntimeView> {
  const r = settingsRoutes.find((x) => x.method === 'GET' && x.path === '/character/runtime');
  const res = await r!.handler({ method: 'GET', path: '/character/runtime', params: {}, query: new URLSearchParams('demo=logged-out'), body: null });
  return runtimeView(res.body as WireRuntimePublic);
}

describe('settings kernel', () => {
  it('「改用 Pi」applies at once, like the desktop card, and shows the result', async () => {
    // Codex answers only with harness_bridge on.
    pluginsOn('harness_bridge');
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const runtime = await loggedOutRuntime();
    render(
      <SettingsHost runtime={runtime} scopes={null} recheckPerms={async () => 'denied'}>
        <KernelGroup />
      </SettingsHost>,
    );
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: '改用 Pi' })[0]!));
    expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', { backend: 'pi', runtime_source: 'bundled' }, undefined);
    expect(screen.getByTestId('toast').textContent).toBe('已改用 Pi');
    expect(screen.queryByText(/未应用/)).toBeNull();
    expect(screen.getByRole('radio', { name: /Pi/ }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText(/^未就绪/)).toBeNull();
  });

  it('names the failed re-check without reading as signed in', async () => {
    pluginsOn('harness_bridge');
    const runtime = await loggedOutRuntime();
    render(
      <SettingsHost runtime={runtime} scopes={null} recheckPerms={async () => 'denied'}>
        <KernelGroup />
      </SettingsHost>,
    );
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '重新检测' })));
    expect(screen.getByTestId('toast').textContent).toBe('重新检测：Codex 仍未登录（停在「已登录」这一格）');
  });
});
