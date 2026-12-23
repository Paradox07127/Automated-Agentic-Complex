import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { DIAG_STATE } from '../../src/mock/diag';
import { diagView } from '../../src/pages/settings/diag';
import { HookRows } from '../../src/pages/settings/groups/Hooks';
import { SettingsHost } from './settingsHarness';

const DIAG = diagView({ ...DIAG_STATE, hooks: { claude: { installed: false, last_at: null } } });

let bridge: AgenticComplexBridge;
beforeEach(() => {
  bridge = window.agenticComplex = createFakeBridge({ surface: 'main', still: true, capabilities: { runInTerminal: true } });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const runKeys = () => within(screen.getByRole('list', { name: 'Claude Code 审批接入安装步骤' })).getAllByRole('button', { name: '在终端运行' });

it('runs only the install commands the app gives, and none when it gives none', async () => {
  const run = vi.spyOn(bridge.open, 'runInTerminal');
  const info = await bridge.app.info();
  render(<SettingsHost diag={DIAG}><HookRows /></SettingsHost>);
  await waitFor(() => expect(runKeys()[0]!.getAttribute('aria-disabled')).toBeNull());
  await act(async () => void fireEvent.click(runKeys()[0]!));
  expect(run.mock.calls).toEqual([[info.hookInstallSteps[0]!.command]]);
  cleanup();
  vi.spyOn(bridge.app, 'info').mockResolvedValue({ ...info, hookInstallSteps: [] });
  render(<SettingsHost diag={DIAG}><HookRows /></SettingsHost>);
  await screen.findByText('当前版本未提供自动安装命令');
  await act(async () => void fireEvent.click(runKeys()[0]!));
  expect(run).toHaveBeenCalledOnce();
});
