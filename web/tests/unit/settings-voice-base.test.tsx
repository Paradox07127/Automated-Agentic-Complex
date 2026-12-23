import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { WireVoiceBaseModel } from '../../src/domain/wire';
import { demoNative } from '../../src/mock/settings';
import { ServicesGroup } from '../../src/pages/settings/groups/Services';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

configure({ asyncUtilTimeout: 3000 });

const OFF: ServiceRecord = { mode: 'off', url: '', ssh_host: '', start_script: '', command: [], cwd: '' };
const RECORDS = { tts: OFF, tts_api: OFF, tts_openai: OFF, tts_breeze: OFF, motion: OFF, mocap: OFF, llm: OFF };
const RUNTIMES = { tts: null, tts_api: null, tts_openai: null, tts_breeze: null, motion: null, mocap: null, llm: null };
const READY: WireVoiceBaseModel = {
  state: 'ready', fraction: 1, bytes_done: 2_636_117_526, bytes_total: 2_636_117_526, reason: null, version: 'gsv-v5-9bee803', variant: 'v5turbo', in_use: true,
  old: [{ version: 'gsv-v4-0a1b2c3', bytes: 1_234_000_000, modified: Date.UTC(2026, 11, 3, 12) / 1000 }],
};
const ABSENT: WireVoiceBaseModel = { ...READY, state: 'absent', fraction: null, bytes_done: null, old: [] };

/** The base model agentd holds; each write below changes it as speech.py's routes do. */
let base: WireVoiceBaseModel;
let writes: Array<[string, string, unknown]>;

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  pluginsOn();
  writes = [];
  const agentd = window.agenticComplex.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    if (!path.startsWith('/voice/base')) return real(method as 'GET', path, body);
    if (method !== 'GET') writes.push([method, path, body]);
    if (path === '/voice/base/retry' || path === '/voice/base/import') base = { ...base, state: 'downloading', fraction: 0.42 };
    if (path === '/voice/base/cancel' || (method === 'DELETE' && path === '/voice/base')) base = ABSENT;
    if (path.startsWith('/voice/base/old/')) base = { ...base, old: [] };
    return Promise.resolve({ status: 200, body: base });
  }) as AgenticComplexBridge['agentd']['request']);
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const click = (el: Element) => act(async () => void fireEvent.click(el));
const row = (name: string) => within(screen.getByRole('group', { name }));
const dialog = (name: string) => within(screen.getByRole('dialog', { name }));

/** The voice card on built-in GPT-SoVITS with 语音模型 open. */
async function draw() {
  const n = await demoNative(null);
  render(
    <SettingsHost native={{ ...n, saved: { ...n.saved, voiceProvider: 'gsv_cpp' } }}>
      <ServicesGroup ids={['tts']} records={RECORDS} runtimes={RUNTIMES} onRun={vi.fn()} disabled={false} />
    </SettingsHost>,
  );
  await click(await screen.findByRole('button', { name: /^语音模型/ }));
  await waitFor(() => row('当前版本'));
}

it('deletes the base model and an old version only after a confirm, which says she falls silent without the one in use', async () => {
  base = READY;
  await draw();
  await click(screen.getByRole('button', { name: /旧版本/ }));
  await click(row('v4 │ 12月3日').getByRole('button', { name: '删除' }));
  expect(writes).toEqual([]);
  await click(dialog('删除旧版本 v4 │ 12月3日？').getByRole('button', { name: '删除' }));
  await click(row('当前版本').getByRole('button', { name: '删除' }));
  const ask = dialog('删除 GPT-SoVITS 底模 gsv-v5-9bee803？');
  expect(ask.getByText(/删除后角色将仅以文字回复/)).toBeTruthy();
  expect(writes).toEqual([['DELETE', '/voice/base/old/gsv-v4-0a1b2c3', undefined]]);
  await click(ask.getByRole('button', { name: '删除' }));
  expect(writes.at(-1)).toEqual(['DELETE', '/voice/base', undefined]);
});

it('replaces the base model after a confirm: deletes it, then imports the folder picked', async () => {
  base = READY;
  const folder = { handle: 'base-handle', displayName: 'GSV.CPP' };
  vi.spyOn(window.agenticComplex!.files, 'pickFolder').mockResolvedValue(folder);
  await draw();
  await click(row('当前版本').getByRole('button', { name: '更多' }));
  await click(screen.getByRole('menuitem', { name: '替换' }));
  expect(writes).toEqual([]);
  await click(dialog('替换 GPT-SoVITS 底模 gsv-v5-9bee803？').getByRole('button', { name: '替换' }));
  await waitFor(() => expect(writes).toEqual([['DELETE', '/voice/base', undefined], ['POST', '/voice/base/import', { folder }]]));
});

it('downloads a missing base model with its progress, and cancels it', async () => {
  base = ABSENT;
  await draw();
  await click(row('当前版本').getByRole('button', { name: '下载' }));
  expect((await screen.findByRole('meter')).getAttribute('aria-valuenow')).toBe('42');
  await click(screen.getByRole('button', { name: '取消' }));
  expect(writes.map((c) => c[1])).toEqual(['/voice/base/retry', '/voice/base/cancel']);
});
