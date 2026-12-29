// 设置 › 关于's update row, from what the shell offers.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { UpdateOffer } from '../../../protocol/ui-bridge/shell.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoNative } from '../../src/mock/settings';
import { AboutGroup } from '../../src/pages/settings/groups/About';
import { followDevMode } from '../../src/shell/devMode';
import { SettingsHost } from './settingsHarness';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  delete window.agenticComplex;
});

it('reports a failed developer mode change and keeps a successful retry after reopening', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  const { settings } = window.agenticComplex;
  await settings.save({ dev: true });
  const refused = { error: 'write_failed', restart: 'none' as const, values: {}, notApplied: [] };
  vi.spyOn(settings, 'save').mockResolvedValueOnce(refused);
  await followDevMode();
  render(<SettingsHost native={{ ...await demoNative(), ...await settings.read() }}><AboutGroup /></SettingsHost>);
  const toggle = screen.getByRole('switch', { name: '开发者模式' });
  await act(async () => void fireEvent.click(toggle));
  expect(screen.getByRole('alert').textContent).toContain('开发者模式');
  screen.getByRole('group', { name: '日志目录' });
  await act(async () => void fireEvent.click(toggle));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('group', { name: '日志目录' })).toBeNull();
  await act(() => followDevMode());
  expect((await settings.read()).saved.dev).toBe(false);
  expect(toggle.getAttribute('aria-checked')).toBe('false');
});

it('offers a found version for download, shows how far it is, then installs on a click', async () => {
  const { app } = (window.agenticComplex = createFakeBridge({ surface: 'main', still: true }));
  const snap = await app.runtime();
  let push: (s: typeof snap) => void = () => {};
  vi.spyOn(app, 'onRuntime').mockImplementation((cb) => ((push = cb), () => {}));
  const action = vi.spyOn(app, 'action');
  render(<SettingsHost><AboutGroup /></SettingsHost>);
  const offer = (state: UpdateOffer['state'], fraction = 0) => act(async () => push({ ...snap, update: { version: '0.3.0', state, fraction, bytes: 200e6 } }));
  await offer('found');
  fireEvent.click(screen.getByRole('button', { name: '下载 0.3.0' }));
  expect(action).toHaveBeenLastCalledWith('download_update');
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  await offer('downloading', 0.4);
  expect(screen.getByRole('meter', { name: '正在下载 0.3.0' }).getAttribute('aria-valuenow')).toBe('40');
  clock.mockReturnValue(11_000);
  await offer('downloading', 0.6);
  screen.getByText('4.0 MB/s');
  clock.mockRestore();
  await offer('ready');
  screen.getByText('0.3.0 下次打开时更新');
  fireEvent.click(screen.getByRole('button', { name: '立即重启更新' }));
  expect(action).toHaveBeenLastCalledWith('install_update');
});

it.each([['not_implemented', '仅正式安装的应用支持检查更新'], ['offline', /后台服务未运行/]])('says why a check for updates failed with %s', async (code, said) => {
  const { app } = (window.agenticComplex = createFakeBridge({ surface: 'main', still: true }));
  vi.spyOn(app, 'action').mockRejectedValue(Object.assign(new Error(code), { code }));
  render(<SettingsHost><AboutGroup /></SettingsHost>);
  fireEvent.click(screen.getByRole('button', { name: '立即检查' }));
  expect(await screen.findByText(said)).toBeTruthy();
});

it('keeps 更新渠道 while updates are not checked by themselves, since 检查更新 follows it', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  const native = await demoNative();
  render(<SettingsHost native={{ ...native, saved: { ...native.saved, update: false } }}><AboutGroup /></SettingsHost>);
  expect(screen.getByRole('group', { name: '更新渠道' })).toBeTruthy();
});

it('opens the repository in the browser from the version card', () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  const url = vi.spyOn(window.agenticComplex.open, 'url');
  render(<SettingsHost><AboutGroup /></SettingsHost>);
  fireEvent.click(screen.getByRole('button', { name: 'GitHub' }));
  expect(url).toHaveBeenCalledWith('https://github.com/Paradox07127/Automated-Agentic-Complex');
});
