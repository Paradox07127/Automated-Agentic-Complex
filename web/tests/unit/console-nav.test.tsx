import { QueryClientProvider } from '@tanstack/react-query';
import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand, DesktopState } from '../../src/bridge/protocol';
import type { RuntimeProcess } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import { ConsoleRoot } from '../../src/surfaces/desktop/ConsoleRoot';
import { state } from './desktopHarness';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

function mount(patch: { hidden?: boolean; agentd?: Partial<RuntimeProcess> } = {}) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  const { onRuntime } = bridge.app;
  vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => onRuntime((s) => cb({ ...s, visibility: { hidden: patch.hidden === true },
    processes: { ...s.processes, agentd: { ...s.processes.agentd, ...patch.agentd } } })));
  window.agenticComplex = bridge;
  let send: (c: DesktopCommand) => void = () => {};
  let visible: (v: boolean) => void = () => {};
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => ((send = cb), () => {}));
  vi.spyOn(bridge.window, 'onVisibility').mockImplementation((cb) => ((visible = cb), () => {}));
  let push: (s: DesktopState) => void = () => {};
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => ((push = cb), () => {}));
  render(<QueryClientProvider client={createQueryClient()}><ConsoleRoot /></QueryClientProvider>);
  flush(() => send({ kind: 'openConsole' }));
  return { bridge, visible, push: (s: DesktopState) => flush(() => push(s)) };
}
const menu = () => screen.queryByRole('dialog', { name: 'Agentic Complex 菜单' });

it('drops the card when native hides the panel, so a later resize cannot show it again', () => {
  const { visible } = mount();
  expect(menu()).toBeTruthy();
  flush(() => visible(false));
  expect(menu()).toBeNull();
});

it('asks once before 退出, and Escape takes the question back without closing the menu', () => {
  const { bridge } = mount();
  const action = vi.spyOn(bridge.desktop, 'action').mockResolvedValue(undefined);
  const quit = () => fireEvent.click(screen.getByRole('button', { name: '退出 Agentic Complex' }));
  const asked = () => screen.queryByRole('alertdialog', { name: '退出确认' });
  quit();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(asked()).toBeNull();
  expect(menu()).toBeTruthy();
  quit();
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(within(asked()!).getByRole('button', { name: '退出' }));
  expect(action).toHaveBeenCalledExactlyOnceWith('quit');
});

it.each([['隐藏', false, 'hide'], ['显示', true, 'show']])('%s on her card does what it says', async (name, hidden, sent) => {
  const { bridge, push } = mount({ hidden });
  const action = vi.spyOn(bridge.desktop, 'action').mockResolvedValue(undefined);
  push(state());
  await flush(async () => {});
  await flush(async () => void fireEvent.click(screen.getByRole('button', { name })));
  expect(action.mock.calls).toEqual([[sent]]);
});

it('says when 后台服务 starts again while it backs off', async () => {
  const { push } = mount({ agentd: { state: 'backoff', backoff: 8 } });
  push(state());
  await flush(async () => {});
  expect(within(screen.getByRole('group', { name: '后台服务状态' })).getByText(/8/)).toBeTruthy();
});
