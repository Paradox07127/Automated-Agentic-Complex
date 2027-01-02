import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, StreamEvent } from '../../src/bridge/protocol';
import type { WireRecognizerModel, WireVoiceBaseModel, WireVoiceModel, WireVoiceModelJob, WireVoiceModels } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView } from '../../src/pages/settings/ctx';
import { GeneralGroup } from '../../src/pages/settings/groups/General';
import { ServicesGroup } from '../../src/pages/settings/groups/Services';
import { pluginsOn, pluginsReset, setPlugins } from './plugins';
import { SettingsHost } from './settingsHarness';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

const MODEL: WireVoiceModel = { id: 'q8_0', name: 'Q8_0', precision: 'q8_0', bytes: 3_568_844_480, estimate_gib: 4.7, default: true, installed: false, current: false, source: null, update_available: false, partial_bytes: 0 };
const READY: WireVoiceBaseModel = {
  state: 'ready', fraction: 1, bytes_done: 2_636_117_526, bytes_total: 2_636_117_526, reason: null, version: 'gsv-v5-9bee803', in_use: true, disk_bytes: 2_636_117_526,
};
const ABSENT: WireVoiceBaseModel = { ...READY, state: 'absent', fraction: null, bytes_done: null, disk_bytes: 0 };
const REC: WireRecognizerModel = { state: 'ready', fraction: 1, bytes_done: 239_549_735, bytes_total: 239_549_735, reason: null, version: 'sensevoice-c71f0ce0', disk_bytes: 239_549_735, used: true };
const OFF: ServiceRecord = { mode: 'off', url: '', command: [], cwd: '' };
const RECORDS = { tts_api: OFF, tts_openai: OFF, tts_breeze: OFF, motion: OFF, mocap: OFF, llm: OFF };
const RUNTIMES = { tts_api: null, tts_openai: null, tts_breeze: null, motion: null, mocap: null, llm: null };

/** Breeze's library and GPT-SoVITS's base model as agentd holds them; each write below changes them as its routes do. */
let lib: WireVoiceModels;
let base: WireVoiceBaseModel;
let rec: WireRecognizerModel;
let writes: Array<[string, string, unknown]>;

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  pluginsOn();
  writes = [];
  lib = { models: [MODEL], job: null, current: null };
  base = ABSENT;
  rec = { ...REC, state: 'absent', fraction: null, bytes_done: null, disk_bytes: 0, used: false };
  const agentd = window.agenticComplex.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    const forBase = path.startsWith('/voice/base');
    const forRec = path.startsWith('/recognizer/model');
    if (!forBase && !forRec && !path.startsWith('/voice/models')) return real(method as 'GET', path, body);
    if (method !== 'GET') writes.push([method, path, body]);
    if (path === '/voice/models/download') lib = { ...lib, job: { id: 'q8_0', source: 'huggingface', fraction: 0.42, bytes_done: 1_498_914_681, bytes_total: 3_568_844_480, state: 'downloading', reason: null } };
    if (path === '/voice/models/cancel') lib = { ...lib, job: null };
    if (method === 'DELETE' && !forBase && !forRec) lib = { models: [MODEL], job: null, current: null };
    if (path === '/voice/base/retry') base = { ...base, state: 'downloading', fraction: 0.42 };
    if (path === '/voice/base/import') base = { ...base, reason: 'import_missing:1' };
    if (path === '/voice/base/cancel' || (method === 'DELETE' && path === '/voice/base')) base = ABSENT;
    if (method === 'DELETE' && forRec) rec = { ...rec, state: 'absent', fraction: null, bytes_done: null, disk_bytes: 0 };
    return Promise.resolve({ status: 200, body: forBase ? base : forRec ? rec : lib });
  }) as AgenticComplexBridge['agentd']['request']);
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

async function draw(voiceProvider: 'breeze_cpp' | 'gsv_cpp' = 'breeze_cpp') {
  const n = await demoNative();
  render(
    <SettingsHost native={{ ...n, saved: { ...n.saved, voiceProvider } }}>
      <ServicesGroup ids={['tts']} records={RECORDS} runtimes={RUNTIMES} onRun={vi.fn()} disabled={false} />
    </SettingsHost>,
  );
}
const row = (name: string) => within(screen.getByRole('group', { name }));
const dialog = (name: string) => within(screen.getByRole('alertdialog', { name }));
const click = (el: Element) => act(async () => void fireEvent.click(el));

it('downloads the default model with its progress, and cancels it', async () => {
  await draw();
  await click(await screen.findByRole('button', { name: '下载（3.6 GB）' }));
  await waitFor(() => expect(row('标准').getByRole('meter').getAttribute('aria-valuenow')).toBe('42'));
  await click(row('标准').getByRole('button', { name: '取消' }));
  expect(writes).toEqual([['POST', '/voice/models/download', { id: 'q8_0' }], ['POST', '/voice/models/cancel', undefined]]);
  await waitFor(() => expect(screen.queryByRole('meter')).toBeNull());
});

it('deletes a model only after a confirm, which says she falls silent without it', async () => {
  lib = { models: [{ ...MODEL, installed: true, current: true }], job: null, current: 'q8_0' };
  await draw();
  await click(await screen.findByRole('button', { name: /^语音模型/ }));
  await click(row('标准').getByRole('button', { name: '删除' }));
  expect(writes).toEqual([]);
  const dialog = screen.getByRole('alertdialog', { name: '删除模型「标准」？' });
  expect(dialog.textContent).toContain('删除后角色将仅以文字回复');
  await click(within(dialog).getByRole('button', { name: '删除' }));
  expect(writes).toEqual([['DELETE', '/voice/models/q8_0', undefined]]);
});

/** agentd's `voice_download` on the feed. */
const followers = new Set<(e: StreamEvent) => void>();
const tell = (id: string, job: object | null) => act(async () => followers.forEach((f) => f({ event: 'voice_download', id: null, data: JSON.stringify({ id, job }) })));
const readsOf = (path: string) => vi.mocked(window.agenticComplex!.agentd.request).mock.calls.filter(([method, at]) => method === 'GET' && at === path).length;

it('follows the downloads as agentd tells of them, and reads the models again only at the end', async () => {
  const job: WireVoiceModelJob = { id: 'q8_0', source: 'huggingface', fraction: 0.42, bytes_done: 1, bytes_total: 2, state: 'downloading', reason: null };
  lib = { ...lib, job };
  base = { ...ABSENT, state: 'downloading', fraction: 0.1 };
  vi.spyOn(window.agenticComplex!.feed, 'subscribe').mockImplementation((f) => (followers.add(f), () => void followers.delete(f)));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    await draw();
    const progress = () => screen.getAllByRole('meter').map((m) => m.getAttribute('aria-valuenow'));
    await waitFor(() => expect(progress()).toEqual(['42']));
    await tell('voice.breeze', { ...job, fraction: 0.8 });
    await waitFor(() => expect(progress()).toEqual(['80']));
    await act(async () => void vi.advanceTimersByTime(10_000));
    expect([readsOf('/voice/models'), readsOf('/voice/base')]).toEqual([1, 1]);
    lib = { models: [{ ...MODEL, installed: true, current: true }], job: null, current: 'q8_0' };
    await tell('voice.breeze', { ...job, fraction: 1, state: 'done' });
    await waitFor(() => expect(screen.queryByRole('meter')).toBeNull());
    expect([readsOf('/voice/models'), readsOf('/voice/base')]).toEqual([2, 1]);
    cleanup();
    await drawBase();
    await waitFor(() => expect(progress()).toEqual(['10']));
    await tell('voice.base', { ...job, fraction: 0.6 });
    await waitFor(() => expect(progress()).toEqual(['60']));
    base = READY;
    await tell('voice.base', { ...job, state: 'done' });
    await waitFor(() => expect(screen.queryByRole('meter')).toBeNull());
  } finally {
    vi.useRealTimers();
    followers.clear();
  }
});

it('says at 回复语言 that Breeze shows Japanese replies as text only', async () => {
  const n = await demoNative();
  for (const [provider, told] of [['breeze_cpp', true], ['gsv_cpp', false]] as const) {
    render(<SettingsHost runtime={runtimeView(WIRE_RUNTIME)} native={{ ...n, saved: { ...n.saved, mute: false, voiceProvider: provider, replyLang: 'ja' } }}><GeneralGroup /></SettingsHost>);
    expect((await screen.findByRole('button', { name: /回复用的语言/ })).textContent).toContain('日本語');
    expect(screen.queryByText('Breeze 不会说日语，日语回复只显示文字') !== null).toBe(told);
    cleanup();
  }
});

it('says under 跟随对话 that replies are text only while the language in use is Japanese', async () => {
  const n = await demoNative(), agentd = window.agenticComplex!.agentd, real = agentd.request.bind(agentd);
  const runtime = runtimeView(WIRE_RUNTIME);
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
    await waitFor(() => expect(screen.queryByText('Breeze 不会说日语，日语回复只显示文字') !== null).toBe(told));
    cleanup();
  }
});

/** The voice card on built-in GPT-SoVITS with 语音模型 open. */
async function drawBase() {
  await draw('gsv_cpp');
  await click(await screen.findByRole('button', { name: /^语音模型/ }));
  await waitFor(() => row('当前版本'));
}

it('deletes the base model only after a confirm, which says she falls silent without the one in use', async () => {
  base = READY;
  await drawBase();
  await click(row('当前版本').getByRole('button', { name: '删除' }));
  const ask = dialog('删除 GPT-SoVITS 底模 gsv-v5-9bee803？');
  expect(ask.getByText(/删除后角色将仅以文字回复/)).toBeTruthy();
  expect(writes).toEqual([]);
  await click(ask.getByRole('button', { name: '删除' }));
  expect(writes).toEqual([['DELETE', '/voice/base', undefined]]);
});

it('keeps the installed base when the picker is cancelled and replaces it in one import when confirmed', async () => {
  base = READY;
  const folder = { handle: 'base-handle', displayName: 'GSV.CPP' };
  vi.spyOn(window.agenticComplex!.files, 'pickFolder').mockResolvedValueOnce(null).mockResolvedValue(folder);
  await drawBase();
  const replace = async () => {
    await click(row('当前版本').getByRole('button', { name: '更多' }));
    await click(screen.getByRole('menuitem', { name: '替换' }));
    await click(dialog('替换 GPT-SoVITS 底模 gsv-v5-9bee803？').getByRole('button', { name: '替换' }));
  };
  await replace();
  expect(writes).toEqual([]);
  await replace();
  await waitFor(() => expect(writes).toEqual([['POST', '/voice/base/import', { folder }]]));
  expect(await screen.findByText(/当前底模仍可用.*缺少 1 个/)).toBeTruthy();
});

it('downloads a missing base model with its progress, and cancels it', async () => {
  base = ABSENT;
  await drawBase();
  await click(row('当前版本').getByRole('button', { name: '下载' }));
  expect((await screen.findByRole('meter')).getAttribute('aria-valuenow')).toBe('42');
  await click(screen.getByRole('button', { name: '取消' }));
  expect(writes.map((c) => c[1])).toEqual(['/voice/base/retry', '/voice/base/cancel']);
});

it('says why the base model did not download', async () => {
  base = { ...ABSENT, state: 'failed', reason: 'download' };
  await drawBase();
  expect(row('当前版本').getByText('下载已中断，请检查网络连接或在「语音模型」中切换下载来源后重试')).toBeTruthy();
});

it('shows update for outdated Breeze model, cleanup for partials and GSV leftovers, and SenseVoice delete', async () => {
  lib = { models: [{ ...MODEL, installed: true, current: true, update_available: true }], job: null, current: 'q8_0' };
  base = { ...ABSENT, disk_bytes: 1_000_000 };
  rec = REC;
  await draw();
  await click(await screen.findByRole('button', { name: /^语音模型/ }));
  expect(row('标准').getByRole('button', { name: '更新' })).toBeTruthy();
  expect(row('当前版本').getByRole('button', { name: '清理' })).toBeTruthy();
  await click(row('本地识别模型').getByRole('button', { name: '删除' }));
  await click(within(screen.getByRole('dialog', { name: '删除语音识别模型 sensevoice-c71f0ce0？' })).getByRole('button', { name: '删除' }));
  expect(writes).toEqual([['DELETE', '/recognizer/model', undefined]]);
});

it('lets the user delete stored Breeze models while the voice plugin is off while disabling download and activate', async () => {
  setPlugins({ 'plugins.voice': false });
  lib = { models: [{ ...MODEL, installed: true, current: false }, { ...MODEL, id: 'q4_k', name: 'Q4_K', precision: 'q4_k', default: false, partial_bytes: 500_000 }], job: null, current: null };
  await draw();
  await click(await screen.findByRole('button', { name: /^语音模型/ }));
  expect(row('标准').getByRole('button', { name: '使用' }).getAttribute('aria-disabled')).toBe('true');
  expect(row('标准').getByRole('button', { name: '删除' }).getAttribute('aria-disabled')).toBeNull();
  expect(row('精简').getByRole('button', { name: '下载' }).getAttribute('aria-disabled')).toBe('true');
  expect(row('精简').getByRole('button', { name: '清理' }).getAttribute('aria-disabled')).toBeNull();
});

it('ignores a delayed download reply once a terminal voice_download feed refresh has landed', async () => {
  const agentd = window.agenticComplex!.agentd;
  const real = agentd.request.bind(agentd);
  let finishBreeze!: (body: WireVoiceModels) => void;
  let finishBase!: (body: WireVoiceBaseModel) => void;
  let finishRec!: (body: WireRecognizerModel) => void;
  rec = { ...REC, state: 'absent', fraction: null, bytes_done: null, disk_bytes: 0, used: true };
  vi.spyOn(window.agenticComplex!.feed, 'subscribe').mockImplementation((f) => (followers.add(f), () => void followers.delete(f)));
  vi.spyOn(agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    if (method === 'POST' && path === '/voice/models/download') return new Promise((r) => (finishBreeze = (b) => r({ status: 200, body: b as never })));
    if (method === 'POST' && path === '/voice/base/retry') return new Promise((r) => (finishBase = (b) => r({ status: 200, body: b as never })));
    if (method === 'POST' && path === '/recognizer/model/download') return new Promise((r) => (finishRec = (b) => r({ status: 200, body: b as never })));
    if (method === 'GET' && path === '/voice/models') return Promise.resolve({ status: 200, body: lib as never });
    if (method === 'GET' && path === '/voice/base') return Promise.resolve({ status: 200, body: base as never });
    if (method === 'GET' && path === '/recognizer/model') return Promise.resolve({ status: 200, body: rec as never });
    return real(method as 'GET', path, body);
  }) as AgenticComplexBridge['agentd']['request']);

  try {
    await draw();
    await click(await screen.findByRole('button', { name: /^语音模型/ }));

    const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

    // Breeze download fails immediately on feed while POST reply is still delayed.
    const breezeDownloading: WireVoiceModelJob = { id: 'q8_0', source: 'huggingface', fraction: 0.1, bytes_done: 1, bytes_total: 10, state: 'downloading', reason: null };
    const breezeFailed: WireVoiceModelJob = { ...breezeDownloading, state: 'failed', reason: 'download' };
    await click(row('标准').getByRole('button', { name: '下载' }));
    lib = { ...lib, job: breezeFailed };
    await tell('voice.breeze', breezeFailed);
    await waitFor(() => expect(screen.getByRole('button', { name: '重试' })).toBeTruthy());
    finishBreeze({ ...lib, job: breezeDownloading });
    await flush();
    expect(screen.queryByRole('meter')).toBeNull();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();

    // Base model download fails immediately on feed while POST reply is still delayed.
    await click(row('当前版本').getByRole('button', { name: '下载' }));
    base = { ...ABSENT, state: 'failed', reason: 'download' };
    await tell('voice.base', { ...breezeDownloading, state: 'failed', reason: 'download' });
    await waitFor(() => expect(row('当前版本').getByText(/下载已中断/)).toBeTruthy());
    finishBase({ ...ABSENT, state: 'downloading', fraction: 0.1 });
    await flush();
    expect(screen.queryByRole('meter')).toBeNull();
    expect(row('当前版本').getByText(/下载已中断/)).toBeTruthy();

    // Recognizer model download fails immediately on feed while POST reply is still delayed.
    await click(row('本地识别模型').getByRole('button', { name: '下载' }));
    rec = { ...rec, state: 'failed', reason: 'download' };
    await tell('voice.recognizer', { ...breezeDownloading, state: 'failed', reason: 'download' });
    await waitFor(() => expect(row('本地识别模型').getByText(/下载已中断/)).toBeTruthy());
    finishRec({ ...rec, state: 'downloading', fraction: 0.1, reason: null });
    await flush();
    expect(screen.queryByRole('meter')).toBeNull();
    expect(row('本地识别模型').getByText(/下载已中断/)).toBeTruthy();
  } finally {
    followers.clear();
  }
});
