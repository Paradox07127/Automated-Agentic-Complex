import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand, DesktopState } from '../../src/bridge/protocol';
import type { RuntimeProcess } from '../../src/bridge/runtimeSnapshot';
import { ConsoleRoot } from '../../src/surfaces/desktop/ConsoleRoot';
import { pendingOf, state } from './desktopHarness';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

function mount(patch: { hidden?: boolean; agentd?: Partial<RuntimeProcess>; configError?: string } = {}) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  const { onRuntime } = bridge.app;
  vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => onRuntime((s) => cb({ ...s, config_error: patch.configError ?? null, visibility: { hidden: patch.hidden === true },
    processes: { ...s.processes, agentd: { ...s.processes.agentd, ...patch.agentd } } })));
  window.agenticComplex = bridge;
  let send: (c: DesktopCommand) => void = () => {};
  let visible: (v: boolean) => void = () => {};
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => ((send = cb), () => {}));
  vi.spyOn(bridge.window, 'onVisibility').mockImplementation((cb) => ((visible = cb), () => {}));
  vi.spyOn(bridge.desktop, 'onPresence').mockReturnValue(() => {});
  let push: (s: DesktopState) => void = () => {};
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => ((push = cb), () => {}));
  render(<ConsoleRoot />);
  flush(() => send({ kind: 'openConsole', id: 1 }));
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

it('says that 退出 failed while the configuration cannot be read', async () => {
  const { bridge } = mount({ configError: 'line 3' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(bridge.desktop, 'action').mockRejectedValue(new Error('no'));
  fireEvent.click(screen.getByRole('button', { name: '退出 Agentic Complex' }));
  await flush(async () => void fireEvent.click(screen.getByRole('button', { name: '退出' })));
  screen.getByText('未能退出应用，请重试');
});

it.each([['隐藏', false, 'hide'], ['显示', true, 'show']])('%s on her card does what it says', async (name, hidden, sent) => {
  const { bridge, push } = mount();
  const action = vi.spyOn(bridge.desktop, 'action').mockResolvedValue(undefined);
  push(state({ hidden }));
  await flush(async () => {});
  await flush(async () => void fireEvent.click(screen.getByRole('button', { name })));
  expect(action.mock.calls).toEqual([[sent]]);
});

it('switches once from the hidden character card without showing her or opening a page, and allows retry', async () => {
  const { bridge, push } = mount({ hidden: true });
  const open = vi.spyOn(bridge.window, 'openMain');
  const action = vi.spyOn(bridge.desktop, 'action');
  type Result = Awaited<ReturnType<typeof bridge.character.switchTo>>;
  let resolve!: (result: Result) => void;
  const pending = new Promise<Result>((done) => { resolve = done; });
  const change = vi.spyOn(bridge.character, 'switchTo').mockReturnValueOnce(pending).mockResolvedValue({ ok: true });
  const a = { id: 'a', name: '甲' }, b = { id: 'b', name: '乙' };
  push(state({ hidden: true, character: a, characters: [a] }));
  const picker = () => screen.queryByRole('button', { name: '切换角色' });
  expect(picker()).toBeNull();
  push(state({ hidden: true, character: a, characters: [a, b] }));
  fireEvent.click(picker()!);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(picker()?.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(picker()!);
  const pick = () => fireEvent.click(screen.getByRole('button', { name: '切换到 乙' }));
  screen.getByRole('button', { name: '切换到 乙' }).focus();
  pick();
  pick();
  expect(document.activeElement).toBe(picker());
  expect(change).toHaveBeenCalledExactlyOnceWith('b');
  await flush(async () => resolve({ ok: false, stage: 'avatar', reason: 'switch_timeout' }));
  expect(screen.getByText(/未能切换至 乙/)).toBeTruthy();
  await flush(async () => void pick());
  expect(change.mock.calls).toEqual([['b'], ['b']]);
  expect(picker()?.getAttribute('aria-expanded')).toBe('false');
  expect(open).not.toHaveBeenCalled();
  expect(action).not.toHaveBeenCalled();
});

it('opens 功能 in the main window and closes the menu', () => {
  const { bridge } = mount();
  const open = vi.spyOn(bridge.window, 'openMain');
  fireEvent.click(within(screen.getByRole('group', { name: '常用入口' })).getByRole('button', { name: '功能' }));
  expect(open).toHaveBeenCalledExactlyOnceWith('/features?');
  expect(menu()).toBeNull();
});

it('names a session that waits in its own app and goes to it, beside the approval that is counted apart', async () => {
  const { bridge, push } = mount();
  const waits = { id: 'claude:5e10c3a2-7b9d-4f1e-8a6c-2d4e6f8a0b1c', status: 'needs_you' as const, own_app: true, updated_at: 1 };
  vi.mocked(bridge.desktop.onPresence).mock.calls.forEach(([cb]) => cb({ sessions: [waits], pending: pendingOf({ approvals: [{ title: 'Edit: a.ts' }], waiting: 2 }) } as never));
  const jump = vi.spyOn(bridge.open, 'jumpToSession').mockResolvedValue();
  push(state({ waiting: 2 }));
  const row = await screen.findByRole('button', { name: /demo-app.*待批准 · Claude Code/ });
  expect(screen.getByRole('button', { name: /Edit: a\.ts/ }).textContent).not.toMatch(/另有/);
  await flush(async () => void fireEvent.click(row));
  expect(jump).toHaveBeenCalledExactlyOnceWith(waits.id);
  expect(menu()).toBeNull();
});

it('says when 后台服务 starts again while it backs off', async () => {
  const { push } = mount({ agentd: { state: 'backoff', backoff: 8 } });
  push(state());
  await flush(async () => {});
  expect(within(screen.getByRole('group', { name: '后台服务状态' })).getByText(/8/)).toBeTruthy();
});

it('a session that waits has its row, and leads to it, while its title cannot be read', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
  const { bridge, push } = mount();
  const waits = { id: 'claude:5e10c3a2-7b9d-4f1e-8a6c-2d4e6f8a0b1c', status: 'needs_you' as const, own_app: true, updated_at: 1 };
  const real = bridge.agentd.request.bind(bridge.agentd);
  let up = false;
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (m, p, b) => (p === '/sessions' && !up ? { status: 503, body: null } : real(m, p, b)) as never);
  vi.mocked(bridge.desktop.onPresence).mock.calls.forEach(([cb]) => cb({ sessions: [waits], pending: pendingOf({ waiting: 1 }) } as never));
  const jump = vi.spyOn(bridge.open, 'jumpToSession').mockResolvedValue();
  push(state({ waiting: 1 }));
  const row = await screen.findByRole('button', { name: /Claude Code/ });
  up = true;
  await flush(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
  expect(screen.getByRole('button', { name: /demo-app.*Claude Code/ })).toBeTruthy();
  vi.useRealTimers();
  await flush(async () => void fireEvent.click(row));
  expect(jump).toHaveBeenCalledExactlyOnceWith(waits.id);
});
