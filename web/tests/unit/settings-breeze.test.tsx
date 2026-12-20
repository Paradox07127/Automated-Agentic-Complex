// 服务 › 语音合成 under Breeze: the current model or none yet, the one job row, the 语音模型 fold (download, cancel, use, delete,
// import, download source, licence), the failure sentences, and the Speak row and the guide offering Breeze's default model.
import type { ReactNode } from 'react';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { ServiceId, ServiceRecord } from '../../src/bridge/services';
import type { WireVoiceModel, WireVoiceModelJob, WireVoiceModels } from '../../src/domain/wire';
import { WIRE_DIAG_CONNECTIONS, WIRE_TTS } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { diagView } from '../../src/pages/settings/diag';
import type { Native } from '../../src/pages/settings/native';
import { ServicesGroup } from '../../src/pages/settings/groups/Services';
import { modelName } from '../../src/pages/settings/groups/BreezeModels';
import { breezeBase } from '../../src/pages/settings/groups/breezeLibrary';
import { VoiceRows } from '../../src/pages/settings/groups/Speak';
import type { WireDiagSlice } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

configure({ asyncUtilTimeout: 3000 });

const CATALOG: WireVoiceModel[] = [
  { id: 'q8_0', name: 'Q8_0', precision: 'q8_0', bytes: 3_568_844_480, estimate_gib: 4.7, default: true, installed: false, current: false, source: null },
  { id: 'q4_k', name: 'Q4_K', precision: 'q4_k', bytes: 2_538_909_376, estimate_gib: 3.5, default: false, installed: false, current: false, source: null },
];
const NONE: WireVoiceModels = { models: CATALOG, job: null, current: null };
const installed = (current: string | null, ...ids: string[]): WireVoiceModels => ({
  models: CATALOG.map((m) => (ids.includes(m.id) ? { ...m, installed: true, current: m.id === current, source: 'huggingface@e4fae64' } : m)),
  job: null,
  current,
});
const job = (state: WireVoiceModelJob['state'], fraction: number, reason: string | null = null, id = 'q8_0'): WireVoiceModelJob =>
  // agentd's bytes are those on disk so far.
  ({ id, source: state === 'importing' ? null : 'huggingface', fraction, bytes: Math.round(fraction * 3_568_844_480), state, reason });

const OFF: ServiceRecord = { mode: 'off', url: '', ssh_host: '', start_script: '', command: [], cwd: '' };
const RECORDS: Record<ServiceId, ServiceRecord> = { tts: OFF, tts_api: OFF, tts_openai: OFF, tts_breeze: OFF, motion: OFF, mocap: OFF, llm: OFF };
const RUNTIMES = { tts: null, tts_api: null, tts_openai: null, tts_breeze: null, motion: null, mocap: null, llm: null };
const BREEZE_OFF = { ...WIRE_TTS.off, reason: 'breeze_model_absent' };

let native: Native;
let diag: WireDiagSlice | null;
/** The library agentd holds; each write below changes it as breeze_models.py does. */
let lib: WireVoiceModels;
let calls: Array<[string, string, unknown]>;

/** agentd: the /voice/models routes on `lib`, everything else as the fake bridge answers. */
function stubAgentd() {
  const agentd = window.agenticComplex!.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    if (!path.startsWith('/voice/models')) return real(method as 'GET', path, body);
    calls.push([method, path, body]);
    const id = (body as { id?: string } | undefined)?.id;
    if (path === '/voice/models/download') lib = { ...lib, job: job('downloading', 0.42, null, id) };
    if (path === '/voice/models/cancel') lib = { ...lib, job: null };
    if (path === '/voice/models/activate') lib = { ...lib, current: id!, models: lib.models.map((m) => ({ ...m, current: m.id === id })) };
    if (method === 'DELETE') {
      const gone = path.split('/').pop();
      lib = { current: lib.current === gone ? null : lib.current, job: null, models: lib.models.map((m) => (m.id === gone ? { ...m, installed: false, current: false } : m)) };
    }
    if (path === '/voice/models/import') {
      lib = { ...lib, job: job('importing', 0.3, null, 'mine') };
      return Promise.resolve({ status: 202, body: { job: lib.job } });
    }
    return Promise.resolve({ status: 200, body: lib });
  }) as AgenticComplexBridge['agentd']['request']);
}

function Harness({ children, sel }: { children: ReactNode; sel?: string }) {
  return (
    <SettingsHost native={native} agentdOff={false} item={null} sel={sel} diag={diagView(diag)} goPage={vi.fn()} recheckPerms={async () => 'denied'}>
      {children}
    </SettingsHost>
  );
}

function draw(sel?: string, records = RECORDS) {
  render(
    <Harness sel={sel}>
      <ServicesGroup ids={['tts']} records={records} runtimes={RUNTIMES} onStart={vi.fn()} onStop={vi.fn()} onRestart={vi.fn()} disabled={false} />
    </Harness>,
  );
}

const card = () => screen.getByRole('region', { name: '语音合成' });
const row = (name: string, within_: HTMLElement = card()) => within(within_).getByRole('group', { name });
const click = (el: Element) => act(async () => void fireEvent.click(el));
const posted = (path: string) => calls.filter((c) => c[1] === path).map((c) => [c[0], c[2]]);
/** 语音模型: its fold, there once the library is read. */
const modelFold = () => within(card()).getByRole('button', { name: /^语音模型/ }).closest('[data-stub="Fold"]') as HTMLElement;
/** Opens 语音模型 once the library is read. */
const openPanel = async () => {
  await click(await waitFor(() => within(card()).getByRole('button', { name: /^语音模型/ })));
};
const providerLamp = (value: string) => document.querySelector(`tr[data-row-id="${value}"] [data-stub="StatusTag"]`)?.textContent ?? null;

beforeEach(async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  const n = await demoNative(null);
  native = { ...n, saved: { ...n.saved, voiceProvider: 'breeze_cpp' } };
  diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts: BREEZE_OFF } } as WireDiagSlice;
  lib = NONE;
  calls = [];
  pluginsOn();
  stubAgentd();
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  localStorage.removeItem('ef.settings.pendingRestart');
  window.location.hash = '';
});

describe('服务 › 语音合成 under Breeze', () => {
  it('lists Breeze first with its memory, and hides the GPT-SoVITS rows and 运行方式', async () => {
    lib = installed('q4_k', 'q4_k');
    draw();
    await waitFor(() => expect(within(card()).getByRole('row', { name: /Breeze/ }).textContent).toContain('约 3.5 GB 内存'));
    expect(within(card()).getByRole('row', { name: /GPT-SoVITS 接口/ }).textContent).not.toContain('GB');
    expect(within(card()).queryByRole('group', { name: '运行方式' })).toBeNull();
    expect(within(card()).queryByRole('group', { name: '合成档位' })).toBeNull();
    expect(within(card()).queryByRole('group', { name: '底模' })).toBeNull();
    expect(modelFold().textContent).toContain('精简 │ Q4_K │ 约 3.5 GB 内存');
  });

  it('says on the 语音模型 fold that its memory is an estimate, and its ⓘ leaves the fold shut', async () => {
    lib = installed('q4_k', 'q4_k');
    draw();
    await waitFor(() => expect(modelFold().textContent).toContain('约 3.5 GB 内存'));
    const tip = within(modelFold()).getByRole('button', { name: '说明' });
    await click(tip);
    expect(screen.queryByRole('region', { name: '语音模型' })).toBeNull();
    act(() => void fireEvent.focus(tip));
    expect(screen.getByRole('tooltip').textContent).toContain('资源占用基于同类设备实测估算');
  });

  it('shows GPT-SoVITS at 2.7 GB of graphics memory on Windows and Breeze at the default model before any is current', async () => {
    window.agenticComplex = { ...window.agenticComplex!, platform: 'windows' };
    stubAgentd();
    draw();
    await waitFor(() => expect(within(card()).getByRole('row', { name: /Breeze/ }).textContent).toContain('约 4.7 GB 显存'));
    expect(within(card()).getByRole('row', { name: /GPT-SoVITS 接口/ }).textContent).toContain('约 2.7 GB 显存');
  });

  it('tells no model yet from a missing engine by agentd\'s reason', async () => {
    draw();
    await waitFor(() => expect(providerLamp('breeze')).toBe('未下载语音模型'));
    await waitFor(() => expect(modelFold().textContent).toContain('未下载语音模型'));
    cleanup();
    // No model either: the engine is what is missing.
    diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts: { ...WIRE_TTS.off, reason: 'not_configured:breeze_cpp' } } } as WireDiagSlice;
    draw();
    await waitFor(() => expect(modelFold().textContent).toContain('未下载语音模型'));
    expect(providerLamp('breeze')).toBe('不支持：Breeze 语音引擎未安装或文件不完整');
  });

  it('downloads the default model with progress and its source, polls while it runs, and cancels it', async () => {
    draw();
    await click(await waitFor(() => within(modelFold()).getByRole('button', { name: '下载（3.6 GB）' })));
    expect(posted('/voice/models/download')).toEqual([['POST', { id: 'q8_0' }]]);
    const jobRow = await waitFor(() => row('标准'));
    expect(jobRow.textContent).toContain('正在从 Hugging Face 下载');
    expect(within(jobRow).getByRole('meter', { name: '标准 进度' }).getAttribute('aria-valuenow')).toBe('42');
    const reads = () => calls.filter((c) => c[0] === 'GET').length;
    const before = reads();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await click(within(jobRow).getByRole('button', { name: '取消' }));
    expect(posted('/voice/models/cancel')).toEqual([['POST', undefined]]);
    await waitFor(() => expect(within(card()).queryByRole('group', { name: '标准' })).toBeNull());
    const settled = reads();
    await new Promise((r) => setTimeout(r, 1300));
    expect(reads()).toBe(settled);
  });

  it('switches to another installed model and deletes one after a confirm that says she falls silent', async () => {
    lib = installed('q8_0', 'q8_0', 'q4_k');
    draw();
    await openPanel();
    const panel = screen.getByRole('region', { name: '语音模型' });
    expect(row('精简', panel).textContent).toContain('Q4_K │ 2.5 GB │ 约 3.5 GB 内存');
    await click(within(row('精简', panel)).getByRole('button', { name: '使用' }));
    expect(posted('/voice/models/activate')).toEqual([['POST', { id: 'q4_k' }]]);
    await waitFor(() => expect(within(row('精简', panel)).queryByText('使用中')).not.toBeNull());
    await click(within(row('精简', panel)).getByRole('button', { name: '删除' }));
    expect(posted('/voice/models/q4_k')).toEqual([]);
    const dialog = screen.getByRole('dialog', { name: '删除模型「精简」？' });
    expect(dialog.textContent).toContain('当前正在使用该模型。删除后角色将仅以文字回复');
    await click(within(dialog).getByRole('button', { name: '删除' }));
    expect(posted('/voice/models/q4_k')).toEqual([['DELETE', undefined]]);
    await click(within(modelFold()).getByRole('button', { name: /^语音模型/ }));
    await waitFor(() => expect(modelFold().textContent).toContain('未下载语音模型'));
  });

  it('imports a picked file as a job titled 导入的模型 with progress, and posts nothing when the pick is cancelled', async () => {
    lib = installed('q8_0', 'q8_0');
    const file = { handle: 'gguf-handle', displayName: 'mine.gguf' };
    const pick = vi.spyOn(window.agenticComplex!.files, 'pickFile').mockResolvedValueOnce(null).mockResolvedValueOnce(file);
    draw();
    await openPanel();
    const importRow = row('导入本地模型', screen.getByRole('region', { name: '语音模型' }));
    await click(within(importRow).getByRole('button', { name: '选择文件' }));
    expect(pick).toHaveBeenCalledWith({ purpose: 'voice_model' });
    expect(posted('/voice/models/import')).toEqual([]);
    await click(within(importRow).getByRole('button', { name: '选择文件' }));
    expect(posted('/voice/models/import')).toEqual([['POST', { path: file }]]);
    const jobRow = await waitFor(() => row('导入的模型'));
    expect(jobRow.textContent).toContain('正在导入本地文件');
    expect(within(jobRow).getByRole('meter', { name: '导入的模型 进度' }).getAttribute('aria-valuenow')).toBe('30');
    expect(within(importRow).getByRole('button', { name: '选择文件' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('says what each failure means and what to do, with retry for a catalog model', async () => {
    const sentences: Array<[string, string]> = [
      ['disk_space', '磁盘空间不足，请释放空间后重试'],
      ['download', '下载已中断，请检查网络连接或在「语音模型」中切换下载来源后重试'],
      ['sha_mismatch', '下载文件校验未通过，已自动删除，请重试或切换下载来源'],
      ['error:OSError', '下载或导入未能完成，请重试；若持续失败，请查看 ⓘ 中的错误类型'],
    ];
    for (const [reason, text] of sentences) {
      lib = { ...NONE, job: job('failed', 0.6, reason) };
      draw();
      const failed = await waitFor(() => row('标准'));
      expect(failed.textContent, reason).toContain(text);
      cleanup();
    }
    lib = { ...NONE, job: job('failed', 0.6, 'error:OSError') };
    draw();
    const failed = await waitFor(() => row('标准'));
    await click(within(failed).getByRole('button', { name: '说明' }));
    expect([...document.querySelectorAll('[role="tooltip"]')].map((t) => t.textContent).join('\n')).toContain('错误类型：OSError');
    await click(within(failed).getByRole('button', { name: '重试' }));
    expect(posted('/voice/models/download')).toEqual([['POST', { id: 'q8_0' }]]);
  });

  it('keeps a running download on screen through a failed read and reads on until it ends', async () => {
    lib = { ...NONE, job: job('downloading', 0.42) };
    const request = vi.mocked(window.agenticComplex!.agentd.request);
    const stubbed = request.getMockImplementation()!;
    let fail = false;
    request.mockImplementation(((method: string, path: string, body?: unknown) => {
      if (fail && method === 'GET' && path === '/voice/models') {
        fail = false;
        return Promise.reject(new Error('agentd went away'));
      }
      return stubbed(method as 'GET', path, body);
    }) as typeof stubbed);
    draw();
    await waitFor(() => row('标准'));
    fail = true;
    await waitFor(() => expect(fail).toBe(false));
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(row('标准').textContent).toContain('正在从 Hugging Face 下载');
    lib = { ...NONE, job: job('downloading', 0.8) };
    await waitFor(() => expect(within(row('标准')).getByRole('meter', { name: '标准 进度' }).getAttribute('aria-valuenow')).toBe('80'));
  });

  it('offers 使用 rather than a download when the default model is downloaded but none is in use', async () => {
    lib = installed(null, 'q8_0');
    draw();
    await click(await waitFor(() => within(modelFold()).getByRole('button', { name: '使用' })));
    expect(posted('/voice/models/download')).toEqual([]);
    expect(posted('/voice/models/activate')).toEqual([['POST', { id: 'q8_0' }]]);
  });

  it('opens 语音模型 when search lands on its download source', async () => {
    lib = installed('q8_0', 'q8_0');
    draw('voiceModelSource');
    await waitFor(() => row('模型下载来源'));
  });

  it('shows no GPT-SoVITS memory on Windows while GPT-SoVITS runs on a service', async () => {
    window.agenticComplex = { ...window.agenticComplex!, platform: 'windows' };
    stubAgentd();
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_api' } };
    draw(undefined, { ...RECORDS, tts_api: { ...OFF, mode: 'url', url: 'http://127.0.0.1:9880' } });
    const tableRow = (value: string) => document.querySelector(`tr[data-row-id="${value}"]`)?.textContent;
    await waitFor(() => expect(tableRow('breeze')).toContain('约 4.7 GB 显存'));
    expect(tableRow('gsv')).not.toContain('GB');
  });

  it('names a catalog model by agentd\'s precision', () => {
    expect(modelName(CATALOG[0]!)).toBe('标准');
  });

  it('counts a download\'s total as the model\'s size, not the bytes on disk so far', () => {
    const half = breezeBase({ ...NONE, job: job('downloading', 0.5) });
    expect([half.bytes_done, half.bytes_total]).toEqual([1_784_422_240, 3_568_844_480]);
    expect(breezeBase({ ...NONE, job: job('failed', 0.5, 'download') }).bytes_total).toBe(3_568_844_480);
  });

  it('writes the download source to voiceModelSource and shows the licence link', async () => {
    lib = installed('q8_0', 'q8_0');
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    draw();
    await openPanel();
    const panel = screen.getByRole('region', { name: '语音模型' });
    const source = row('模型下载来源', panel);
    await click(within(source).getByRole('button', { name: '模型下载来源' }));
    await click(screen.getByRole('option', { name: '镜像（hf-mirror.com）' }));
    expect(save).toHaveBeenLastCalledWith({ voiceModelSource: 'hf_mirror' });
    expect(within(panel).getByRole('link', { name: '查看许可' }).getAttribute('href')).toBe('https://huggingface.co/BreezeBlue/Breeze-TTS-2/blob/main/LICENSE');
  });

  it('offers 句中声音 under Breeze only, writing voiceInlineSounds', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    draw();
    await click(await within(row('句中声音')).findByRole('switch', { name: '句中声音' }));
    expect(save).toHaveBeenLastCalledWith({ voiceInlineSounds: false });
    await click(within(within(card()).getByRole('grid', { name: '语音合成接口' })).getByRole('radio', { name: 'GPT-SoVITS 接口' }));
    expect(within(card()).queryByRole('group', { name: '句中声音' })).toBeNull();
  });
});

describe('说话 and the guide under Breeze', () => {
  it('the speech row says no model yet and downloads the default model', async () => {
    render(
      <Harness>
        <VoiceRows />
      </Harness>,
    );
    const tts = await waitFor(() => {
      const r = document.querySelector('[data-row="tts"]') as HTMLElement;
      expect(r.textContent).toContain('未下载语音模型');
      return r;
    });
    // agentd's reason says it at once; the offer waits for the library's read.
    await click(await waitFor(() => within(tts).getByRole('button', { name: '下载（3.6 GB）' })));
    expect(posted('/voice/models/download')).toEqual([['POST', { id: 'q8_0' }]]);
    expect(calls.some((c) => c[1].startsWith('/voice/base'))).toBe(false);
  });

  it('a download started on the speech row shows in the library, and the speech row offers it again once it fails', async () => {
    render(
      <Harness>
        <VoiceRows>
          <ServicesGroup ids={['tts']} records={RECORDS} runtimes={RUNTIMES} onStart={vi.fn()} onStop={vi.fn()} onRestart={vi.fn()} disabled={false} />
        </VoiceRows>
      </Harness>,
    );
    const tts = () => document.querySelector('[data-row="tts"]') as HTMLElement;
    await click(await waitFor(() => within(tts()).getByRole('button', { name: '下载（3.6 GB）' })));
    await waitFor(() => expect(within(row('标准')).getByRole('meter', { name: '标准 进度' }).getAttribute('aria-valuenow')).toBe('42'));
    expect(within(tts()).queryByRole('button', { name: '下载（3.6 GB）' })).toBeNull();
    lib = { ...lib, job: job('failed', 0.42, 'download') };
    await waitFor(() => within(tts()).getByRole('button', { name: '下载（3.6 GB）' }));
  });

  it('the speech row activates the default model when it is downloaded but none is in use', async () => {
    lib = installed(null, 'q8_0');
    render(
      <Harness>
        <VoiceRows />
      </Harness>,
    );
    await click(await waitFor(() => within(document.querySelector('[data-row="tts"]') as HTMLElement).getByRole('button', { name: '使用' })));
    expect(posted('/voice/models/download')).toEqual([]);
    expect(posted('/voice/models/activate')).toEqual([['POST', { id: 'q8_0' }]]);
  });

  it('the guide offers Breeze\'s default model and downloads it, never asking for the GPT-SoVITS base model', async () => {
    window.location.hash = '#/?demo=voice-breeze-none';
    window.agenticComplex = createFakeBridge({ surface: 'onboarding', still: true });
    stubAgentd();
    const base = vi.spyOn(window.agenticComplex.agentd, 'request');
    const router = createRouter({ routeTree: createRootRoute({ component: OnboardingPage }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(<RouterProvider router={router} />);
    await screen.findByRole('radiogroup', { name: '角色名册' });
    fireEvent.click(screen.getByRole('tab', { name: '03 声音' }));
    const model = await waitFor(() => {
      const r = document.querySelector('[data-row="voiceModel"]') as HTMLElement;
      expect(r).toBeTruthy();
      return r;
    });
    await click(within(model).getByRole('button', { name: /下载/ }));
    expect(posted('/voice/models/download')).toEqual([['POST', { id: 'q8_0' }]]);
    await waitFor(() => expect(model.textContent).toContain('%'));
    expect(base.mock.calls.some((c) => String(c[1]).startsWith('/voice/base'))).toBe(false);
  });

  it('the guide names Breeze\'s model and says what a failed download means, on 声音 and 完成, as the settings card does', async () => {
    window.location.hash = '#/?demo=voice-breeze-none';
    window.agenticComplex = createFakeBridge({ surface: 'onboarding', still: true });
    lib = { ...NONE, job: job('failed', 0.6, 'sha_mismatch') };
    stubAgentd();
    const router = createRouter({ routeTree: createRootRoute({ component: OnboardingPage }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(<RouterProvider router={router} />);
    await screen.findByRole('radiogroup', { name: '角色名册' });
    fireEvent.click(screen.getByRole('tab', { name: '03 声音' }));
    const sentence = '下载文件校验未通过，已自动删除，请重试或切换下载来源';
    await waitFor(() => expect(document.querySelector('[data-row="voiceModel"]')?.textContent).toContain(sentence));
    const modelRow = document.querySelector('[data-row="voiceModel"]') as HTMLElement;
    expect(modelRow.textContent).toContain('语音模型');
    expect(modelRow.textContent).not.toContain('底模');
    fireEvent.click(screen.getByRole('tab', { name: '04 完成' }));
    const guide = document.querySelector('[data-page="onboarding"]') as HTMLElement;
    await waitFor(() => expect(guide.getAttribute('data-step')).toBe('4'));
    expect(document.querySelector('[data-row="voiceModel"]')).toBeNull();
    expect(guide.textContent).toContain(sentence);
  });
});
