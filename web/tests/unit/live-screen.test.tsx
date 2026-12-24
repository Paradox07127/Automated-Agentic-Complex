// 实时桌面协作: its own key, and sharing that only the host starts and stops.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { LiveScreen } from '../../src/pages/settings/groups/LiveScreen';
import { isDisabled } from './dom';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

let request: MockInstance<AgenticComplexBridge['agentd']['request']>;
beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  request = vi.spyOn(window.agenticComplex.agentd, 'request');
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const click = (el: Element) => act(async () => void fireEvent.click(el));
const button = (name: string) => screen.getByRole('button', { name });
const draw = () => render(<SettingsHost><LiveScreen /></SettingsHost>);
/** agentd with a key saved, whose sharing state is `on()`. */
const keyed = (on: () => boolean) =>
  request.mockImplementation(async (_, path) => ({ status: 200, body: path === '/live/key' ? { has_key: true, shared: false } : { on: on(), receiving: false, ended: null } }));

it('keeps its own key: never shown, sent only to /live/key, and removed only after a confirm', async () => {
  draw();
  const input = () => screen.getByLabelText('OpenAI API Key', { selector: 'input' });
  await waitFor(() => expect(isDisabled(input())).toBe(false));
  expect(input().getAttribute('type')).toBe('password');
  expect(isDisabled(button('开始协作'))).toBe(true);
  fireEvent.change(input(), { target: { value: ' mock-credential ' } });
  await click(button('保存'));
  await screen.findByRole('button', { name: '替换' });
  expect(document.body.innerHTML).not.toContain('mock-credential');
  await click(button('移除'));
  const posts = () => request.mock.calls.filter(([method]) => method === 'POST').map((c) => [c[1], c[2]]);
  expect(posts()).toEqual([['/live/key', { api_key: 'mock-credential' }]]);
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '移除' }));
  expect(posts().slice(1)).toEqual([['/live/key', { clear_key: true }]]);
  await waitFor(() => expect(isDisabled(button('开始协作'))).toBe(true));
});

it('starts on the AI engine\'s OpenAI key, says so, and still takes a key of its own', async () => {
  request.mockImplementation(async (_, path) => ({ status: 200, body: path === '/live/key' ? { has_key: false, shared: true } : { on: false, receiving: false, ended: null } }));
  draw();
  await screen.findByText('正在使用「AI 引擎」里的 OpenAI 密钥，也可以给协作单独填一个。');
  expect(isDisabled(button('开始协作'))).toBe(false);
  expect(isDisabled(screen.getByLabelText('OpenAI API Key', { selector: 'input' }))).toBe(false);
});

it('runs on the chat\'s model without a key, names it where the picture goes, and leaves the realtime model alone', async () => {
  request.mockImplementation(async (_, path) => ({ status: 200, body: path === '/live/key' ? { has_key: false, shared: false, chat: true } : { on: false, receiving: false, ended: null } }));
  draw();
  await screen.findByText(/正在使用对话用的模型/);
  expect(isDisabled(button('开始协作'))).toBe(false);
  expect(screen.getByText(/画面发给 对话用的模型/)).toBeTruthy();
  expect(screen.queryByText(/发给 OpenAI/)).toBeNull();
  expect(screen.getByText('填写 OpenAI 密钥后才能选。')).toBeTruthy();
});

it('starts and stops through the host, and a start stopped while pending does not show as sharing when it returns', async () => {
  let on = false;
  let release = () => {};
  keyed(() => on);
  const action = vi.spyOn(window.agenticComplex!.desktop, 'action').mockImplementation((_, arg) =>
    arg === 'stop' ? Promise.resolve() : new Promise<void>((resolve) => { release = () => { on = true; resolve(); }; }));
  draw();
  await screen.findByRole('button', { name: '替换' });
  await click(button('开始协作'));
  await click(button('结束协作'));
  expect(action.mock.calls).toEqual([['collaborate', 'start'], ['collaborate', 'stop']]);
  await act(async () => release());
  expect(button('开始协作')).toBeTruthy();
});

it('keeps 结束协作 when the stop returned but sharing is still on', async () => {
  keyed(() => true);
  vi.spyOn(window.agenticComplex!.desktop, 'action').mockResolvedValue(undefined);
  draw();
  await screen.findByRole('button', { name: '替换' });
  await click(button('结束协作'));
  expect(button('结束协作')).toBeTruthy();
});

it('names the background service, not its own switch, while the service is off', () => {
  render(<SettingsHost agentdOff><LiveScreen /></SettingsHost>);
  expect(screen.getAllByText('后台服务未运行').length).toBeGreaterThan(0);
  expect(screen.queryByText('请先开启实时桌面协作。')).toBeNull();
});
