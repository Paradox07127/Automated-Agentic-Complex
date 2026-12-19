// Claude Code 桌面审批: the install commands come from `app.info` `hookInstallSteps`, never from a path the page knows.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AppInfo, AgenticComplexBridge } from '../../src/bridge/protocol';
import { WIRE_DIAG_BUDGET, WIRE_DIAG_CONNECTIONS, WIRE_DIAG_GATE, WIRE_OBSERVATION } from '../../src/mock/fixtures';
import { diagView } from '../../src/pages/settings/diag';
import { HookRows } from '../../src/pages/settings/groups/Hooks';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

const HOOKS = { claude: { installed: false, last_at: null } };
const DIAG = diagView({ gate: WIRE_DIAG_GATE, budget: WIRE_DIAG_BUDGET, hooks: HOOKS, connections: WIRE_DIAG_CONNECTIONS, observation: WIRE_OBSERVATION });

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
  it('runs the dry run the app gave as it is, and shows no Codex row', async () => {
    expect(info.hookInstallSteps).toHaveLength(2);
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
    expect(document.body.textContent).not.toContain('Codex');
  });

  it('disables both terminal steps when this build gives no installer', async () => {
    vi.spyOn(bridge.app, 'info').mockResolvedValue({ ...info, hookInstallSteps: [] });
    render(<Harness />);
    await waitFor(() => expect(within(steps()).getByText('当前版本未提供自动安装命令')).toBeTruthy());
    const buttons = within(steps()).getAllByRole('button', { name: '在终端运行' });
    expect(buttons).toHaveLength(2);
    expect(buttons.map((b) => b.getAttribute('aria-disabled'))).toEqual(['true', 'true']);
    expect(document.body.textContent).not.toMatch(/install_hooks/);
  });
});
