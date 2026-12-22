// Claude Code 桌面审批: the install commands come from `app.info` `hookInstallSteps`, never from a path the page knows.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AppInfo, AgenticComplexBridge } from '../../src/bridge/protocol';
import { WIRE_DIAG_BUDGET, WIRE_DIAG_CONNECTIONS, WIRE_DIAG_GATE } from '../../src/mock/fixtures';
import { DIAG_STATE } from '../../src/mock/diag';
import { diagView } from '../../src/pages/settings/diag';
import { HookRows } from '../../src/pages/settings/groups/Hooks';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

const HOOKS = { claude: { installed: false, last_at: null } };
const DIAG = diagView({ gate: WIRE_DIAG_GATE, budget: WIRE_DIAG_BUDGET, hooks: HOOKS, connections: WIRE_DIAG_CONNECTIONS, mouth_voice: DIAG_STATE.mouth_voice });

function Harness() {
  return (
    <SettingsHost diag={DIAG}>
      <HookRows />
    </SettingsHost>
  );
}

let bridge: AgenticComplexBridge;
let info: AppInfo;
beforeEach(async () => {
  bridge = createFakeBridge({ surface: 'main', still: true, capabilities: { runInTerminal: true } });
  window.agenticComplex = bridge;
  info = await bridge.app.info();
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const steps = () => screen.getByRole('list', { name: 'Claude Code 审批 hook 安装步骤' });

describe('approval hook install steps', () => {
  it('runs the dry run supplied by the app', async () => {
    const run = vi.spyOn(bridge.open, 'runInTerminal');
    render(<Harness />);
    const first = await waitFor(() => {
      const b = within(steps()).getAllByRole('button', { name: '在终端运行' })[0]!;
      expect(b.getAttribute('aria-disabled')).toBeNull();
      return b;
    });
    expect(within(steps()).getAllByRole('listitem')[0]!.textContent).toContain(info.hookInstallSteps[0]!.label);
    await act(async () => void fireEvent.click(first));
    expect(run).toHaveBeenCalledWith(info.hookInstallSteps[0]!.command);
  });

  it('says nothing when the user cancels the shell\'s own confirm before running', async () => {
    const run = vi.spyOn(bridge.open, 'runInTerminal').mockRejectedValue({ code: 'declined', detail: 'open.runInTerminal' });
    render(<Harness />);
    const first = await waitFor(() => {
      const b = within(steps()).getAllByRole('button', { name: '在终端运行' })[0]!;
      expect(b.getAttribute('aria-disabled')).toBeNull();
      return b;
    });
    await act(async () => void fireEvent.click(first));
    expect(run).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('toast')).toBeNull();
  });

  it('disables terminal steps when this build gives no installer', async () => {
    vi.spyOn(bridge.app, 'info').mockResolvedValue({ ...info, hookInstallSteps: [] });
    render(<Harness />);
    await waitFor(() => expect(within(steps()).getByText('当前版本未提供自动安装命令')).toBeTruthy());
    const buttons = within(steps()).getAllByRole('button', { name: '在终端运行' });
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(document.body.textContent).not.toMatch(/install_hooks/);
  });
});

describe('approval hook 重新检测', () => {
  it('shows the check running, then says what it found even when nothing changed', async () => {
    let answer: () => void = () => {};
    vi.spyOn(bridge.agentd, 'request').mockImplementation(
      () => new Promise((resolve) => (answer = () => resolve({ status: 200, body: { ...DIAG_STATE, hooks: HOOKS } }))),
    );
    render(<Harness />);
    const again = screen.getByRole('button', { name: '重新检测' });
    await act(async () => void fireEvent.click(again));
    expect(again.getAttribute('aria-busy')).toBe('true');
    await act(async () => answer());
    await waitFor(() => expect(screen.getByTestId('toast').textContent).toBe('已重新检测。Claude Code 审批 hook：未安装'));
  });
});
