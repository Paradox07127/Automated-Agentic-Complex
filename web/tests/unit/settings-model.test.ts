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
import { labelOf } from '../../src/pages/settings/registry';

const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: createQueryClient() }, children);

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

it('撤销 puts nothing back and says so once a row it would write has changed again, here or elsewhere', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  let native = { ...await demoNative(), ...await bridge.settings.read() };
  const { result, rerender } = renderHook(() => useSettingsModel({ native, runtime: null, models: null }), { wrapper });
  const undo = async () => {
    const save = vi.spyOn(bridge.settings, 'save');
    await act(async () => result.current.toast!.action!.onClick());
    const sent = save.mock.calls.length;
    save.mockRestore();
    return [sent, result.current.toast!.message];
  };
  await act(async () => void (await result.current.set('n_done', 'silent', { n_err: 'silent' })));
  await bridge.settings.save({ n_err: 'card' });
  native = { ...native, ...await bridge.settings.read() };
  rerender();
  expect(await undo()).toEqual([0, `「${labelOf('n_done')}」已被再次修改，未执行撤销`]);
  expect((await bridge.settings.read()).saved).toMatchObject({ n_done: 'silent', n_err: 'card' });

  await act(async () => void (await result.current.set('rnd.quality', 'medium')));
  const back = result.current.toast!;
  await act(async () => void (await result.current.set('rnd.bloom', false)));
  await act(async () => void (await result.current.set('rnd.bloom', true)));
  act(() => result.current.notify(back));
  expect(await undo()).toEqual([0, `「${labelOf('rnd.quality')}」已被再次修改，未执行撤销`]);
});

it('her voice output going on asks first where it would be slow, 语音 itself does not', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const request = bridge.agentd.request.bind(bridge.agentd);
  vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: 'GET', path: string, body: unknown) =>
    path === '/capabilities?voice_speed=1' ? Promise.resolve({ status: 200, body: { voice_slow: true } }) : request(method, path, body)) as typeof request);
  await bridge.settings.save({ mute: true, 'plugins.voice': false });
  const save = vi.spyOn(bridge.settings, 'save');
  const native = { ...await demoNative(), ...await bridge.settings.read() };
  const { result } = renderHook(() => useSettingsModel({ native, runtime: null, models: null }), { wrapper });
  await waitFor(() => expect(result.current.value('mute')).toBe(true));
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
  vi.spyOn(bridge.settings, 'save').mockResolvedValue({ restart: 'none', values: {}, notApplied: [], error: 'config_unreadable' });
  const native = await demoNative();
  const { result } = renderHook(() => useSettingsModel({ native, runtime: null, models: null }), { wrapper });
  await waitFor(() => expect(result.current.value('glassAlpha')).toBe(55));
  await act(async () => void result.current.set('glassAlpha', 70));
  expect(result.current.value('glassAlpha')).toBe(55);
  expect(result.current.toast).toMatchObject({ severity: 'danger' });
});
