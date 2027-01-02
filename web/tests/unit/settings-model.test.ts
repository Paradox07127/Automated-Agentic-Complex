import { createElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { SAVED_QUERY, useNative } from '../../src/data/settings';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import type { WireKernelModel, WireRuntimePublic } from '../../src/domain/wire';
import { effortOptions, runtimeBody, type Vals } from '../../src/pages/settings/fields';
import { useSettingsModel } from '../../src/pages/settings/model';
import { labelOf, rowInUse } from '../../src/pages/settings/registry';
import { SettingsOverlays } from '../../src/pages/settings/SettingsOverlays';
import { settled, ToastHost, type PushToast } from '../../src/shell/toast';

const pushed = vi.hoisted(() => vi.fn<PushToast>());
vi.mock('../../src/shell/toast', async (original) => {
  const mod = await original<typeof import('../../src/shell/toast')>();
  return { ...mod, toast: ((...args: Parameters<PushToast>) => { pushed(...args); return mod.toast(...args); }) as PushToast };
});

/** The model over the bridge's saved settings, read. */
async function savedModel(client = createQueryClient()) {
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const { result } = renderHook(() => useSettingsModel({ native: useNative().data ?? null }), { wrapper });
  await waitFor(() => expect(result.current.value('glassAlpha')).toBe(55));
  return result;
}

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  pushed.mockClear();
  vi.restoreAllMocks();
});

describe('the runtime write a kernel switch makes, as agentd accepts it', () => {
  it('is sent whole with another ACP agent, as agentd starts that one from its own defaults', () => {
    const acp = { ...WIRE_RUNTIME, backend: 'acp' as const, acp_agent: 'goose' };
    expect(runtimeBody(acp, { kernel: 'acp', acpAgent: 'opencode' })).toEqual({ backend: 'acp', acp_agent: 'opencode' });
  });

  it('does not send a saved executable back with other changes', () => {
    const current = { ...WIRE_RUNTIME, executable: '/opt/bin/codex' };
    expect(runtimeBody(current, { maxCost: 2, approvalMode: 'ask' })).toEqual({ max_budget_usd: 2, approval_mode: 'ask' });
    const handle = { handle: 'fresh-picker-handle', displayName: 'codex' };
    expect(runtimeBody(current, { exe: 'codex' }, { exe: handle })).toEqual({ executable: handle });
  });
});

it('offers every effort the engine lists, one without a translation by its own name', () => {
  const listed = [{ id: 'gpt', name: 'gpt', default: true, default_effort: null, supports_images: null, efforts: ['low', 'max', 'ultra', 'persistent'] }] as unknown as WireKernelModel[];
  expect(effortOptions(listed, '', '').map((o) => [o.value, o.label])).toEqual([['', '跟随引擎'], ['low', '低 Low'], ['max', '最高 Max'], ['ultra', 'ultra'], ['persistent', 'persistent']]);
  expect(effortOptions(listed, 'gpt', 'xhigh').at(-1)).toEqual({ value: 'xhigh', label: '很高 xHigh' });
  expect(effortOptions(null, '', 'ultra').map((o) => o.value)).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
});

it('leads a link to a row of Pi alone to the row that stands for it with another engine', () => {
  const on = (vals: Vals, ready = true) => (id: string) => rowInUse(id, vals, { routes: { chat: { ready } } } as WireRuntimePublic);
  const rows = ['chatModel', 'think', 'svc', 'apikey', 'mtest'];
  expect(rows.map(on({ kernel: 'pi' }))).toEqual(rows);
  expect(rows.map(on({ kernel: 'claude', acct: 'existing_login' }))).toEqual(['mainModel', 'mainEffort', 'kcur', 'kcur', 'mtest']);
  expect(on({ kernel: 'codex', acct: 'api_key' })('apikey')).toBe('apikey');
  // Only the Pi behind her misses its account.
  expect(on({ kernel: 'codex', background: 'pi' })('svc')).toBe('background');
  expect(on({ kernel: 'codex', background: 'pi' }, false)('svc')).toBe('kcur');
});

it('saves a move back to the saved value made while the move before it is still saving', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const held: Array<() => void> = [];
  const save = vi.spyOn(bridge.settings, 'save').mockImplementation(() => new Promise((done) => held.push(() => done({ restart: 'none', values: {}, notApplied: [] }))));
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
  expect(pushed).not.toHaveBeenCalled();
  await act(async () => void (await result.current.set('n_done', 'silent', { n_err: 'silent' })));
  const save = vi.spyOn(bridge.settings, 'save');
  await act(async () => pushed.mock.lastCall![1]!.action!.onClick!());
  expect(save.mock.calls).toEqual([[{ n_done: 'card', n_err: 'sound' }]]);
});

it('an answer to a switch not answered yet offers no 撤销: there is no value to go back to', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const read = bridge.settings.read.bind(bridge.settings);
  vi.spyOn(bridge.settings, 'read').mockImplementation(async () => {
    const now = await read();
    return { ...now, saved: { ...now.saved, wintext: null, bgshot: null } };
  });
  const result = await savedModel();
  await act(async () => void (await result.current.set('wintext', true, { bgshot: true })));
  expect(pushed.mock.lastCall).toEqual([`已更改「${labelOf('wintext')}」`, {}]);
});

it('撤销 puts nothing back and says so once a row it would write has changed again, here or elsewhere', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const client = createQueryClient();
  const result = await savedModel(client);
  const undo = async (onClick = pushed.mock.lastCall![1]!.action!.onClick!) => {
    const save = vi.spyOn(bridge.settings, 'save');
    await act(async () => onClick());
    const sent = save.mock.calls.length;
    save.mockRestore();
    return [sent, pushed.mock.lastCall![0]];
  };
  await act(async () => void (await result.current.set('n_done', 'silent', { n_err: 'silent' })));
  await bridge.settings.save({ n_err: 'card' });
  await act(() => client.invalidateQueries(SAVED_QUERY));
  await waitFor(() => expect(result.current.value('n_err')).toBe('card'));
  expect(await undo()).toEqual([0, `「${labelOf('n_done')}」已被再次修改，未执行撤销`]);
  expect((await bridge.settings.read()).saved).toMatchObject({ n_done: 'silent', n_err: 'card' });

  await act(async () => void (await result.current.set('rnd.quality', 'medium')));
  const back = pushed.mock.lastCall![1]!.action!.onClick!;
  await act(async () => void (await result.current.set('rnd.bloom', false)));
  await act(async () => void (await result.current.set('rnd.bloom', true)));
  expect(await undo(back)).toEqual([0, `「${labelOf('rnd.quality')}」已被再次修改，未执行撤销`]);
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
  vi.spyOn(bridge.settings, 'save').mockResolvedValue({ restart: 'none', values: {}, notApplied: [], error: 'config_unreadable' });
  const result = await savedModel();
  await act(async () => void result.current.set('glassAlpha', 70));
  expect(result.current.value('glassAlpha')).toBe(55);
  expect(pushed.mock.lastCall?.[1]).toMatchObject({ severity: 'danger' });
  settled(['glassAlpha']);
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
  vi.spyOn(bridge.settings, 'save').mockResolvedValueOnce({ restart: 'none', values: {}, notApplied: [], error: 'write_failed' });
  await act(async () => void (await model.set('glassAlpha', 70)));
  expect(screen.getByRole('alert').textContent).toContain('磨砂强度');
  await act(async () => void (await model.set('capHide', false)));
  expect(screen.queryByRole('alert')).not.toBeNull();
  await act(async () => void (await model.set('glassAlpha', 60)));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps both notices when two are sent before the next render commit', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  let model!: ReturnType<typeof useSettingsModel>;
  function Page() {
    model = useSettingsModel({ native: useNative().data ?? null });
    return createElement(SettingsOverlays, { model });
  }
  render(createElement(QueryClientProvider, { client: createQueryClient() }, createElement(Page), createElement(ToastHost)));
  await waitFor(() => expect(model.value('glassAlpha')).toBe(55));
  act(() => {
    model.notify({ message: '未实时生效，需要重启应用', severity: 'warning' });
    model.notify({ message: '后续提示', severity: 'success' });
  });
  expect(screen.getByText('未实时生效，需要重启应用')).toBeTruthy();
  expect(screen.getByText('后续提示')).toBeTruthy();
});
