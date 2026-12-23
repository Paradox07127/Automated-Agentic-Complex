import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { WireVoiceModel, WireVoiceModels } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView } from '../../src/pages/settings/ctx';
import { GeneralGroup } from '../../src/pages/settings/groups/General';
import { ServicesGroup } from '../../src/pages/settings/groups/Services';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

configure({ asyncUtilTimeout: 3000 });

const MODEL: WireVoiceModel = { id: 'q8_0', name: 'Q8_0', precision: 'q8_0', bytes: 3_568_844_480, estimate_gib: 4.7, default: true, installed: false, current: false, source: null };
const OFF: ServiceRecord = { mode: 'off', url: '', command: [], cwd: '' };
const RECORDS = { tts: OFF, tts_api: OFF, tts_openai: OFF, tts_breeze: OFF, motion: OFF, mocap: OFF, llm: OFF };
const RUNTIMES = { tts: null, tts_api: null, tts_openai: null, tts_breeze: null, motion: null, mocap: null, llm: null };

/** The library agentd holds; each write below changes it as breeze_models.py does. */
let lib: WireVoiceModels;
let writes: Array<[string, string, unknown]>;

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  pluginsOn();
  writes = [];
  const agentd = window.agenticComplex.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    if (!path.startsWith('/voice/models')) return real(method as 'GET', path, body);
    if (method !== 'GET') writes.push([method, path, body]);
    if (path === '/voice/models/download') lib = { ...lib, job: { id: 'q8_0', source: 'huggingface', fraction: 0.42, bytes: 1_498_914_681, state: 'downloading', reason: null } };
    if (path === '/voice/models/cancel') lib = { ...lib, job: null };
    if (method === 'DELETE') lib = { models: [MODEL], job: null, current: null };
    return Promise.resolve({ status: 200, body: lib });
  }) as AgenticComplexBridge['agentd']['request']);
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

async function draw() {
  const n = await demoNative();
  render(
    <SettingsHost native={{ ...n, saved: { ...n.saved, voiceProvider: 'breeze_cpp' } }}>
      <ServicesGroup ids={['tts']} records={RECORDS} runtimes={RUNTIMES} onRun={vi.fn()} disabled={false} />
    </SettingsHost>,
  );
}
const row = (name: string) => screen.getByRole('group', { name });
const click = (el: Element) => act(async () => void fireEvent.click(el));

it('downloads the default model with its progress, and cancels it', async () => {
  lib = { models: [MODEL], job: null, current: null };
  await draw();
  await click(await screen.findByRole('button', { name: '下载（3.6 GB）' }));
  await waitFor(() => expect(within(row('标准')).getByRole('meter').getAttribute('aria-valuenow')).toBe('42'));
  await click(within(row('标准')).getByRole('button', { name: '取消' }));
  expect(writes).toEqual([['POST', '/voice/models/download', { id: 'q8_0' }], ['POST', '/voice/models/cancel', undefined]]);
  await waitFor(() => expect(screen.queryByRole('meter')).toBeNull());
});

it('deletes a model only after a confirm, which says she falls silent without it', async () => {
  lib = { models: [{ ...MODEL, installed: true, current: true }], job: null, current: 'q8_0' };
  await draw();
  await click(await screen.findByRole('button', { name: /^语音模型/ }));
  await click(within(row('标准')).getByRole('button', { name: '删除' }));
  expect(writes).toEqual([]);
  const dialog = screen.getByRole('dialog', { name: '删除模型「标准」？' });
  expect(dialog.textContent).toContain('删除后角色将仅以文字回复');
  await click(within(dialog).getByRole('button', { name: '删除' }));
  expect(writes).toEqual([['DELETE', '/voice/models/q8_0', undefined]]);
});

it('follows a running download through a failed read', async () => {
  const job = (fraction: number): WireVoiceModels => ({ models: [MODEL], current: null, job: { id: 'q8_0', source: 'huggingface', fraction, bytes: 1, state: 'downloading', reason: null } });
  lib = job(0.42);
  const request = vi.mocked(window.agenticComplex!.agentd.request);
  await draw();
  const progress = () => within(row('标准')).getByRole('meter').getAttribute('aria-valuenow');
  await waitFor(() => expect(progress()).toBe('42'));
  const reads = request.mock.calls.length;
  request.mockRejectedValueOnce(new Error('agentd went away'));
  await waitFor(() => expect(request.mock.calls.length).toBeGreaterThan(reads));
  await act(async () => {});
  expect(progress()).toBe('42');
  lib = job(0.8);
  await waitFor(() => expect(progress()).toBe('80'));
});

it('says at 回复语言 that Breeze shows Japanese replies as text only', async () => {
  const n = await demoNative();
  const runtime = runtimeView({ ...WIRE_RUNTIME, reply_language: 'ja' });
  for (const [provider, told] of [['breeze_cpp', true], ['gsv_cpp', false]] as const) {
    render(<SettingsHost runtime={runtime} native={{ ...n, saved: { ...n.saved, mute: false, voiceProvider: provider } }}><GeneralGroup /></SettingsHost>);
    expect((await screen.findByRole('button', { name: /回复用的语言/ })).textContent).toContain('日本語');
    expect(screen.queryByText('Breeze 不会说日语，日语回复只显示文字') !== null).toBe(told);
    cleanup();
  }
});

it('says under 跟随对话 that replies are text only while the language in use is Japanese', async () => {
  const n = await demoNative(), agentd = window.agenticComplex!.agentd, real = agentd.request.bind(agentd);
  const runtime = runtimeView({ ...WIRE_RUNTIME, reply_language: 'auto' });
  for (const [reply_language, told] of [['ja', true], ['zh-Hans', false]] as const) {
    const asked = vi.fn();
    vi.spyOn(agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
      if (path !== '/state') return real(method as 'GET', path, body);
      asked();
      return Promise.resolve({ status: 200, body: { reply_language } });
    }) as AgenticComplexBridge['agentd']['request']);
    render(<SettingsHost runtime={runtime} native={{ ...n, saved: { ...n.saved, mute: false, voiceProvider: 'breeze_cpp' } }}><GeneralGroup /></SettingsHost>);
    await waitFor(() => expect(asked).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByText('Breeze 不会说日语，日语回复只显示文字') !== null).toBe(told);
    cleanup();
  }
});
