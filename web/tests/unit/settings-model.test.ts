import { createElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeBody } from '../../src/pages/settings/fields';
import { useSettingsModel } from '../../src/pages/settings/model';

const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: createQueryClient() }, children);

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('the runtime write a kernel switch makes, as agentd accepts it', () => {
  const pi = { ...WIRE_RUNTIME, backend: 'pi' as const, runtime_source: 'bundled' as const, auth_source: 'api_key' as const, provider: 'anthropic' };

  it('gives the picked kernel its own source, account and provider', () => {
    expect(runtimeBody(pi, { kernel: 'codex' })).toMatchObject({ backend: 'codex', runtime_source: 'local', provider: '' });
    expect(runtimeBody({ ...pi, auth_source: 'local_no_auth' }, { kernel: 'codex' })).toMatchObject({ auth_source: 'existing_login' });
    expect(runtimeBody({ ...WIRE_RUNTIME, backend: 'codex', auth_source: 'product_login' }, { kernel: 'pi' })).toMatchObject({ backend: 'pi', runtime_source: 'bundled', auth_source: 'api_key' });
    expect(runtimeBody(pi, { kernel: 'acp', acpAgent: 'claude-acp', acpLauncher: 'npx' }))
      .toEqual({ backend: 'acp', runtime_source: 'local', auth_source: 'existing_login', provider: '', acp_agent: 'claude-acp', acp_launcher: 'npx' });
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
  const save = vi.spyOn(bridge.settings, 'save').mockImplementation(() => new Promise((done) => held.push(() => done({ restart: 'none', values: {}, notApplied: [] }))));
  const native = await demoNative();
  const { result } = renderHook(() => useSettingsModel({ native, runtime: null, models: null }), { wrapper });
  await waitFor(() => expect(result.current.value('glassAlpha')).toBe(55));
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
  const native = await demoNative();
  const { result } = renderHook(() => useSettingsModel({ native, runtime: null, models: null }), { wrapper });
  await act(async () => void (await result.current.set('capHide', false)));
  expect(result.current.ok).toBe('capHide');
  expect(result.current.toast).toBeNull();
  await act(async () => void (await result.current.set('n_done', 'silent', { n_err: 'silent' })));
  const save = vi.spyOn(bridge.settings, 'save');
  await act(async () => result.current.toast!.action!.onClick());
  expect(save.mock.calls).toEqual([[{ n_done: 'card', n_err: 'sound' }]]);
});

it('a change the shell refuses keeps the old value and says it was not saved', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.settings, 'save').mockResolvedValue({ restart: 'none', values: {}, notApplied: [], error: 'config_unreadable' });
  const native = await demoNative();
  const { result } = renderHook(() => useSettingsModel({ native, runtime: null, models: null }), { wrapper });
  await waitFor(() => expect(result.current.value('glassAlpha')).toBe(55));
  await act(async () => void result.current.set('glassAlpha', 70));
  expect(result.current.value('glassAlpha')).toBe(55);
  expect(result.current.toast).toMatchObject({ severity: 'danger' });
});
