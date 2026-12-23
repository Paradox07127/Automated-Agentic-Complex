import { createElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { useNative } from '../../src/data/settings';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { runtimeBody } from '../../src/pages/settings/fields';
import { useSettingsModel } from '../../src/pages/settings/model';
import { SettingsOverlays } from '../../src/pages/settings/SettingsOverlays';
import { ToastHost } from '../../src/shell/toast';

/** The model over the bridge's saved settings, read. */
async function savedModel() {
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const { result } = renderHook(() => useSettingsModel({ native: useNative().data ?? null }), { wrapper });
  await waitFor(() => expect(result.current.value('glassAlpha')).toBe(55));
  return result;
}

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('the runtime write a kernel switch makes, as agentd accepts it', () => {
  it('is sent whole with another ACP agent, as agentd starts that one from its own defaults', () => {
    const acp = { ...WIRE_RUNTIME, backend: 'acp' as const, acp_agent: 'goose', acp_launcher: 'npx' as const };
    expect(runtimeBody(acp, { kernel: 'acp', acpAgent: 'opencode', acpLauncher: 'npx' })).toEqual({ backend: 'acp', acp_agent: 'opencode', acp_launcher: 'npx' });
  });

  it('does not send a saved executable back with other changes', () => {
    const current = { ...WIRE_RUNTIME, executable: '/opt/bin/codex' };
    expect(runtimeBody(current, { maxCost: 2, archive: '7d' })).toEqual({ max_budget_usd: 2, history_retention: '7d' });
    const handle = { handle: 'fresh-picker-handle', displayName: 'codex' };
    expect(runtimeBody(current, { exe: 'codex' }, { exe: handle })).toEqual({ executable: handle });
  });
});

it('saves a move back to the saved value made while the move before it is still saving', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const held: Array<() => void> = [];
  const save = vi.spyOn(bridge.settings, 'save').mockImplementation(() => new Promise((done) => held.push(() => done({ restart: 'none', notApplied: [] }))));
  const result = await savedModel();
  act(() => void result.current.set('glassAlpha', 70));
  act(() => void result.current.set('glassAlpha', 55));
  await act(async () => held.splice(0).forEach((go) => go()));
  await act(async () => held.splice(0).forEach((go) => go()));
  expect(save.mock.calls.at(-1)).toEqual([{ glassAlpha: 55 }]);
  expect(result.current.value('glassAlpha')).toBe(55);
});

it('one value saved shows on its row alone; several offer 撤销, which puts all of them back', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const result = await savedModel();
  await act(async () => void (await result.current.set('switchTitle', false)));
  expect(result.current.ok).toBe('switchTitle');
  expect(result.current.toast).toBeNull();
  await act(async () => void (await result.current.set('n_done', 'silent', { n_err: 'silent' })));
  const save = vi.spyOn(bridge.settings, 'save');
  await act(async () => result.current.toast!.action!.onClick());
  expect(save.mock.calls).toEqual([[{ n_done: 'card', n_err: 'sound' }]]);
});

it('her voice output going on asks first where it would be slow, 语音 itself does not', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const request = bridge.agentd.request.bind(bridge.agentd);
  vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: 'GET', path: string, body: unknown) =>
    path === '/capabilities?voice_speed=1' ? Promise.resolve({ status: 200, body: { voice_slow: true } }) : request(method, path, body)) as typeof request);
  await bridge.settings.save({ mute: true, 'plugins.voice': false });
  const save = vi.spyOn(bridge.settings, 'save');
  const result = await savedModel();
  expect(result.current.value('mute')).toBe(true);
  await act(async () => void result.current.set('plugins.voice', true));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ 'plugins.voice': true }));
  await act(async () => void result.current.set('mute', false));
  await waitFor(() => expect(result.current.confirm).not.toBeNull());
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => void result.current.confirm!.onConfirm());
  await waitFor(() => expect(save).toHaveBeenLastCalledWith({ mute: false }));
});

it('a change the shell refuses keeps the old value and says it was not saved', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.settings, 'save').mockResolvedValue({ restart: 'none', notApplied: [], error: 'config_unreadable' });
  const result = await savedModel();
  await act(async () => void result.current.set('glassAlpha', 70));
  expect(result.current.value('glassAlpha')).toBe(55);
  expect(result.current.toast).toMatchObject({ severity: 'danger' });
});

it('the notice of a failed save stays until that row is saved, and no other save takes it down', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  let model!: ReturnType<typeof useSettingsModel>;
  function Page() {
    model = useSettingsModel({ native: useNative().data ?? null });
    return createElement(SettingsOverlays, { model });
  }
  render(createElement(QueryClientProvider, { client: createQueryClient() }, createElement(Page), createElement(ToastHost)));
  await waitFor(() => expect(model.value('glassAlpha')).toBe(55));
  vi.spyOn(bridge.settings, 'save').mockResolvedValueOnce({ restart: 'none', notApplied: [], error: 'write_failed' });
  await act(async () => void (await model.set('glassAlpha', 70)));
  expect(screen.getByRole('alert').textContent).toContain('磨砂强度');
  await act(async () => void (await model.set('capHide', false)));
  expect(screen.queryByRole('alert')).not.toBeNull();
  await act(async () => void (await model.set('glassAlpha', 60)));
  expect(screen.queryByRole('alert')).toBeNull();
});
