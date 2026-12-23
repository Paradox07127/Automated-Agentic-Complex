import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoNative } from '../../src/mock/settings';
import { ResetRow } from '../../src/pages/settings/groups/Data';
import { PiSections } from '../../src/pages/settings/groups/Model';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { SettingsHost } from './settingsHarness';

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const click = (el: Element) => act(async () => void fireEvent.click(el));

it('uses, reconnects or signs out the ChatGPT account whose button was pressed', async () => {
  const saved = (await window.agenticComplex!.agentd.request<WireModelSettings>('GET', '/model/settings')).body as WireModelSettings;
  const profiles = [
    { id: 'p1', email: 'lin@example.com', connected: true, sharing: true },
    { id: 'p2', email: 'work@example.com', connected: true, sharing: false },
    { id: 'p3', email: '', connected: false, sharing: false },
  ];
  const models = { ...saved, provider: 'chatgpt' as const, chatgpt: { active: 'p1', pending: false, error: null, profiles } };
  const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
  render(<SettingsHost native={await demoNative(null)} models={models}><PiSections /></SettingsHost>);
  const items = within(screen.getByRole('list', { name: 'ChatGPT 账号' })).getAllByRole('listitem');
  expect(items[0]!.textContent).toContain('使用中');
  await click(within(items[1]!).getByRole('button', { name: '使用' }));
  await click(within(items[2]!).getByRole('button', { name: '重新连接' }));
  await click(within(items[1]!).getByRole('button', { name: '退出' }));
  expect(request.mock.calls.filter((c) => c[0] === 'POST' && String(c[1]).startsWith('/model/chatgpt/')).map((c) => [c[1], c[2]])).toEqual([
    ['/model/chatgpt/select', { profile_id: 'p2' }],
    ['/model/chatgpt/start', { profile_id: 'p3' }],
    ['/model/chatgpt/logout', { profile_id: 'p2' }],
  ]);
});

it('恢复默认 names the recording it would turn on before it asks', async () => {
  const native = await demoNative(null);
  render(<SettingsHost native={{ ...native, saved: { ...native.saved, keys: false } }}><ResetRow /></SettingsHost>);
  await click(screen.getByRole('button', { name: '恢复默认' }));
  expect(screen.getByRole('dialog').textContent).toContain('将开启：记录键鼠交互频次');
});
