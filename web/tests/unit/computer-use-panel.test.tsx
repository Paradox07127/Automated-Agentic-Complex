import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputerUsePanel } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { ComputerUseRoot } from '../../src/surfaces/desktop/ComputerUseRoot';

// `stack.html#/computer`: what each state shows and what each button asks native for.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const WAITING: ComputerUsePanel = {
  phase: 'waitingPermission', targetApp: 'TextEdit', action: '请明确选择此窗口可用的权限；不选择就不会读取或操作。',
  scopeChips: ['窗口 640', '会话 s1', '10分钟'], permissions: {}, pendingGrants: [], showsPermissionChoices: true, canResume: false,
  challenge: 'c-1',
};

function mount() {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  let push: (p: ComputerUsePanel) => void = () => {};
  vi.spyOn(bridge.computerUse, 'onPanel').mockImplementation((cb) => {
    push = cb;
    return () => {};
  });
  const calls = {
    grant: vi.spyOn(bridge.computerUse, 'grant'),
    revoke: vi.spyOn(bridge.computerUse, 'revoke'),
    resume: vi.spyOn(bridge.computerUse, 'resume'),
    dismiss: vi.spyOn(bridge.computerUse, 'dismiss'),
    stop: vi.spyOn(bridge.computerUse, 'stop'),
    size: vi.spyOn(bridge.window, 'setContentSize'),
  };
  // jsdom lays nothing out; an empty size is not reported.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 240));
  window.agenticComplex = bridge;
  render(<ComputerUseRoot />);
  return { calls, show: (p: ComputerUsePanel) => act(() => push(p)) };
}

describe('the computer-use panel page', () => {
  it('shows the phase, the action, the chips and a switch per scope under its fixed name; a flip asks native', () => {
    const { calls, show } = mount();
    expect(screen.queryByRole('heading')).toBeNull();
    show(WAITING);
    screen.getByRole('heading', { name: '等待你的选择' });
    screen.getByText(WAITING.action);
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(WAITING.scopeChips);
    const switches = screen.getAllByRole('switch');
    expect(switches.map((b) => [b.getAttribute('aria-label'), b.getAttribute('aria-checked')])).toEqual([
      ['观察控件', 'false'], ['读取文字', 'false'], ['查看截图', 'false'], ['执行操作', 'false']]);
    // Not granted by opening the panel: said to screen readers, not in view.
    expect(screen.getByRole('group', { name: '电脑操作' }).getAttribute('aria-describedby')).toBeTruthy();
    expect(screen.getByText('不会因打开此面板自动授权').hidden).toBe(true);
    expect(screen.queryByText('你可以随时停止')).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: '执行操作' }));
    expect(calls.grant).toHaveBeenCalledWith(['control'], 'c-1');
    expect(calls.size).toHaveBeenCalled();
  });

  it('an allowed scope takes it back, a pending or unavailable one is text, and 继续, 停止, 收起 reach native', () => {
    const { calls, show } = mount();
    show({ ...WAITING, phase: 'paused', permissions: { observation: 'allowed', image: 'unavailable' }, pendingGrants: ['text'], canResume: true });
    screen.getByRole('heading', { name: '已暂停' });
    fireEvent.click(screen.getByRole('switch', { name: '观察控件' }));
    expect(calls.revoke).toHaveBeenCalledWith(['observation'], 'c-1');
    expect(screen.getByRole('switch', { name: '读取文字' }).title).toBe('正在确认');
    expect(screen.getByRole('switch', { name: '查看截图' }).title).toBe('不可用');
    fireEvent.click(screen.getByRole('switch', { name: '读取文字' }));
    expect(calls.grant).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    fireEvent.click(screen.getByRole('button', { name: '收起电脑操作状态' }));
    expect([calls.resume, calls.stop, calls.dismiss].map((c) => c.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it('without a pending window there are no permission choices', () => {
    mount().show({ ...WAITING, phase: 'executing', showsPermissionChoices: false });
    screen.getByRole('heading', { name: '正在操作' });
    expect(screen.queryByRole('switch')).toBeNull();
  });
});
