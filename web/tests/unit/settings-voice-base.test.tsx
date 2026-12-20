import type { ReactNode } from 'react';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { ServiceId, ServiceRecord } from '../../src/bridge/services';
import type { WireVoiceBaseModel, WireVoiceModels } from '../../src/domain/wire';
import { WIRE_DIAG_CONNECTIONS, WIRE_TTS, WIRE_TTS_LOCAL } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { diagView } from '../../src/pages/settings/diag';
import type { Native } from '../../src/pages/settings/native';
import { ServicesGroup } from '../../src/pages/settings/groups/Services';
import type { WireDiagSlice } from '../../src/pages/settings/wire';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

configure({ asyncUtilTimeout: 3000 });

const OFF: ServiceRecord = { mode: 'off', url: '', ssh_host: '', start_script: '', command: [], cwd: '' };
const RECORDS: Record<ServiceId, ServiceRecord> = { tts: OFF, tts_api: OFF, tts_openai: OFF, tts_breeze: OFF, motion: OFF, mocap: OFF, llm: OFF };
const RUNTIMES = { tts: null, tts_api: null, tts_openai: null, tts_breeze: null, motion: null, mocap: null, llm: null };
const LIB: WireVoiceModels = {
  models: [{ id: 'q8_0', name: 'Q8_0', precision: 'q8_0', bytes: 3_568_844_480, estimate_gib: 3.8, default: true, installed: true, current: true, source: 'huggingface@e4fae64' }],
  job: null,
  current: 'q8_0',
};
const READY: WireVoiceBaseModel = {
  state: 'ready', fraction: 1, bytes_done: 2_636_117_526, bytes_total: 2_636_117_526, reason: null, version: 'gsv-v5-9bee803', variant: 'v5turbo', in_use: false, old: [],
};
const ABSENT: WireVoiceBaseModel = { ...READY, state: 'absent', fraction: null, bytes_done: null };

let lib: WireVoiceModels;
let native: Native;
/** The base model agentd holds; each write below changes it as speech.py's routes do. */
let base: WireVoiceBaseModel;
type WireTts = typeof WIRE_TTS.ready;
/** The voice block diag reports. */
let tts: WireTts;
let calls: Array<[string, string, unknown]>;

function stubAgentd() {
  const agentd = window.agenticComplex!.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    if (!path.startsWith('/voice/base') && !path.startsWith('/voice/models')) return real(method as 'GET', path, body);
    calls.push([method, path, body]);
    if (path.startsWith('/voice/models')) return Promise.resolve({ status: 200, body: lib });
    if (path === '/voice/base/retry') base = { ...base, state: 'downloading', fraction: 0.42, bytes_done: 1_107_169_361 };
    if (path === '/voice/base/cancel') base = { ...ABSENT, in_use: base.in_use, old: base.old };
    if (path === '/voice/base/import') base = { ...base, state: 'downloading', fraction: 0.1, bytes_done: 263_611_752 };
    if (method === 'DELETE' && path === '/voice/base') base = { ...ABSENT, in_use: base.in_use, old: base.old };
    if (method === 'DELETE' && path.startsWith('/voice/base/old/')) base = { ...base, old: base.old.filter((o) => o.version !== path.split('/').pop()) };
    return Promise.resolve({ status: 200, body: base });
  }) as AgenticComplexBridge['agentd']['request']);
}

function Harness({ children }: { children: ReactNode }) {
  const diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts } } as WireDiagSlice;
  return (
    <SettingsHost native={native} agentdOff={false} item={null} diag={diagView(diag)} goPage={vi.fn()} recheckPerms={async () => 'denied'}>
      {children}
    </SettingsHost>
  );
}

async function draw(provider: string) {
  native = { ...native, saved: { ...native.saved, voiceProvider: provider } };
  render(
    <Harness>
      <ServicesGroup ids={['tts']} records={RECORDS} runtimes={RUNTIMES} onStart={vi.fn()} onStop={vi.fn()} onRestart={vi.fn()} disabled={false} />
    </Harness>,
  );
}

const card = () => screen.getByRole('region', { name: '语音合成' });
const row = (name: string, in_: HTMLElement = card()) => within(in_).getByRole('group', { name });
const click = (el: Element) => act(async () => void fireEvent.click(el));
const sent = (method: string, path: string) => calls.filter((c) => c[0] === method && c[1] === path).map((c) => c[2]);
const panel = () => screen.getByRole('region', { name: '语音模型' });
/** 语音模型's fold toggle, there once what it lists is read. */
const foldKey = () => within(card()).getByRole('button', { name: /^语音模型/ });
/** Opens 语音模型 once what it lists is read. */
const openPanel = async () => {
  const open = await waitFor(foldKey);
  expect(open.getAttribute('aria-expanded')).toBe('false');
  await click(open);
  expect(foldKey().getAttribute('aria-expanded')).toBe('true');
  return waitFor(() => row('当前版本', panel()));
};
const dialog = (name: string) => screen.getByRole('dialog', { name });

beforeEach(async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  base = READY;
  tts = WIRE_TTS.ready;
  lib = LIB;
  calls = [];
  pluginsOn();
  stubAgentd();
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  localStorage.removeItem('ef.settings.pendingRestart');
});

describe('管理模型 with the GPT-SoVITS base model', () => {
  it('deletes the base model after a dialog, then offers 下载 and 从文件夹导入', async () => {
    await draw('breeze_cpp');
    const current = await openPanel();
    await click(within(current).getByRole('button', { name: '删除' }));
    expect(sent('DELETE', '/voice/base')).toEqual([]);
    const ask = dialog('删除 GPT-SoVITS 底模 gsv-v5-9bee803？');
    expect(ask.textContent).not.toContain('正在使用');
    expect(ask.textContent).toContain('将释放约 2.6 GB 磁盘空间，后续可按需重新下载');
    await click(within(ask).getByRole('button', { name: '删除' }));
    expect(sent('DELETE', '/voice/base')).toEqual([undefined]);
    await waitFor(() => expect(row('当前版本', panel()).textContent).toContain('未下载'));
    const actions = within(row('当前版本', panel())).getAllByRole('button').map((b) => b.textContent);
    expect(actions).toEqual(expect.arrayContaining(['下载', '从文件夹导入']));
    await click(within(row('当前版本', panel())).getByRole('button', { name: '下载' }));
    expect(sent('POST', '/voice/base/retry')).toEqual([undefined]);
    await waitFor(() => expect(within(row('当前版本', panel())).getByRole('meter', { name: '底模下载进度' }).getAttribute('aria-valuenow')).toBe('42'));
    await click(within(row('当前版本', panel())).getByRole('button', { name: '取消' }));
    expect(sent('POST', '/voice/base/cancel')).toEqual([undefined]);
  });

  it('says in the delete dialog that replies become text only while the base model is in use', async () => {
    base = { ...READY, in_use: true };
    await draw('gsv_cpp');
    const current = await openPanel();
    await click(within(current).getByRole('button', { name: '删除' }));
    expect(dialog('删除 GPT-SoVITS 底模 gsv-v5-9bee803？').textContent).toContain('当前正在使用该底模。删除后角色将仅以文字回复，直至重新下载或导入。');
  });

  it('replaces the base model: delete, then pick a folder, then import it', async () => {
    const folder = { handle: 'base-handle', displayName: 'GSV.CPP' };
    const order: string[] = [];
    const pick = vi.spyOn(window.agenticComplex!.files, 'pickFolder').mockImplementation(async () => {
      order.push(`pick after ${calls.filter((c) => c[0] !== 'GET').map((c) => `${c[0]} ${c[1]}`).join(', ')}`);
      return folder;
    });
    await draw('breeze_cpp');
    const current = await openPanel();
    await click(within(current).getByRole('button', { name: '更多' }));
    await click(screen.getByRole('menuitem', { name: '替换' }));
    expect(sent('DELETE', '/voice/base')).toEqual([]);
    await click(within(dialog('替换 GPT-SoVITS 底模 gsv-v5-9bee803？')).getByRole('button', { name: '替换' }));
    await waitFor(() => expect(sent('POST', '/voice/base/import')).toEqual([{ folder }]));
    expect(pick).toHaveBeenCalledWith({ purpose: 'voice_base' });
    expect(order).toEqual(['pick after DELETE /voice/base']);
  });

  it('lists an old version by its family and date with its size under 旧版本 and deletes it after a dialog', async () => {
    base = { ...READY, old: [{ version: 'gsv-v4-0a1b2c3', bytes: 1_234_000_000, modified: Date.UTC(2026, 11, 3, 12) / 1000 }] };
    await draw('gsv_remote');
    await openPanel();
    await click(within(panel()).getByRole('button', { name: /旧版本/ }));
    const old = row('v4 │ 12月3日', panel());
    expect(old.closest('[title="gsv-v4-0a1b2c3"]')).not.toBeNull();
    expect(old.textContent).toContain('1.2 GB');
    await click(within(old).getByRole('button', { name: '删除' }));
    expect(sent('DELETE', '/voice/base/old/gsv-v4-0a1b2c3')).toEqual([]);
    const ask = dialog('删除旧版本 v4 │ 12月3日？');
    expect(ask.textContent).toContain('将释放约 1.2 GB 磁盘空间。旧版本删除后不可重新下载');
    await click(within(ask).getByRole('button', { name: '删除' }));
    expect(sent('DELETE', '/voice/base/old/gsv-v4-0a1b2c3')).toEqual([undefined]);
    await waitFor(() => expect(within(panel()).queryByRole('group', { name: 'v4 │ 12月3日' })).toBeNull());
  });

  it('still lists the Breeze models when the base model cannot be read, and reads it again on 重试', async () => {
    const request = vi.mocked(window.agenticComplex!.agentd.request);
    const stubbed = request.getMockImplementation()!;
    let fail = true;
    request.mockImplementation(((method: string, path: string, body?: unknown) => {
      if (fail && path === '/voice/base') return Promise.reject(new Error('agentd went away'));
      return stubbed(method as 'GET', path, body);
    }) as typeof stubbed);
    await draw('breeze_cpp');
    await click(await waitFor(foldKey));
    await waitFor(() => row('标准', panel()));
    const unread = row('当前版本', panel());
    expect(unread.textContent).toContain('未读取');
    fail = false;
    await click(within(unread).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(row('当前版本', panel()).textContent).toContain('gsv-v5-9bee803'));
  });

  it('holds one base model download, progress and import under the built-in engine, whatever diag says of it', async () => {
    const cases: Array<[WireTts, WireVoiceBaseModel]> = [
      [WIRE_TTS_LOCAL.base_absent, ABSENT],
      [WIRE_TTS_LOCAL.base_downloading, { ...ABSENT, state: 'downloading', fraction: 0.42, bytes_done: 1_107_169_361 }],
      [{ ...WIRE_TTS_LOCAL.base_absent, reason: 'base_failed:import_missing:3' }, { ...ABSENT, state: 'failed', reason: 'import_missing:3' }],
    ];
    for (const [voice, model] of cases) {
      tts = voice;
      base = model;
      await draw('gsv_cpp');
      await openPanel();
      const count = (name: string) => within(card()).queryAllByRole('button', { name }).length;
      if (model.state === 'downloading') {
        expect(within(card()).getAllByRole('meter', { name: '底模下载进度' }), model.state).toHaveLength(1);
        expect(count('取消'), model.state).toBe(1);
      } else {
        expect(count('下载'), model.state).toBe(1);
        expect(count('从文件夹导入'), model.state).toBe(1);
      }
      cleanup();
    }
  });

  it('reads nothing and offers no fold while the voice feature is off', async () => {
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), p.id !== 'voice'])));
    await draw('gsv_cpp');
    await new Promise((r) => setTimeout(r, 50));
    expect(row('语音模型').textContent).toContain('已关闭');
    expect(within(card()).queryByRole('button', { name: /^语音模型/ })).toBeNull();
    expect(calls).toEqual([]);
  });
});
