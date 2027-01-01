import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { SettingValue } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireVoiceTuning } from '../../src/domain/wire';
import type { MockRoute } from '../../src/mock/types';
import { VoicePane } from '../../src/pages/character/VoicePane';
import { MODELS_KEY } from '../../src/pages/settings/groups/BreezeModels';
import type { Toast } from '../../src/shell/feedback';
import { toast as pushToast, ToastHost } from '../../src/shell/toast';
import { setPlugins } from './plugins';
import { FakeAudio, UNSET_TUNING, played, type AudioNode } from './fakeAudio';

const noop = () => {};

const sent = (method: string, path: string) =>
  vi.mocked(window.agenticComplex!.agentd.request).mock.calls.filter(([m, p]) => m === method && String(p).startsWith(path)).map(([, , body]) => body);

/** The pane on `provider` (config.json's voiceProvider), the built-in GPT-SoVITS unless said. */
async function open({ toast = noop, tab, provider = 'gsv_cpp', saved = {}, routes = [], client = createQueryClient() }: { client?: QueryClient; toast?: Toast; tab?: 'cfg'; provider?: string; saved?: Record<string, unknown>; routes?: MockRoute[] } = {}) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
  await window.agenticComplex.settings.save({ voiceProvider: provider, ...saved } as Record<string, SettingValue>);
  vi.spyOn(window.agenticComplex.agentd, 'request');
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <VoicePane character="si" toast={toast} {...(tab ? { tab } : {})} />
      </QueryClientProvider>
    </StrictMode>,
  );
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const change = (el: Element, value: string) => act(async () => void fireEvent.change(el, { target: { value } }));
/** The bodies PUT for her voice so far. */
const puts = () => sent('PUT', '/characters/si/voice') as Array<{ tuning: WireVoiceTuning; gsv_api?: unknown; openai_speech?: unknown }>;
const box = (name: string) => screen.getByRole('textbox', { name }) as HTMLInputElement;
const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });
const line = (label: string) => within(screen.getByRole('list', { name: '语音记录' })).getByRole('button', { name: new RegExp(label) });
/** Whether the line's clip plays now (its row keeps the yellow frame after it ends: aria-pressed is the line last pressed). */
const playing = (label: string) => line(label).closest('[data-line]')!.hasAttribute('data-playing');
const toCfg = async () => {
  await screen.findByRole('list', { name: '语音记录' });
  await click(tab('声线'));
  await screen.findByRole('slider', { name: '响度补偿' });
};

beforeEach(() => {
  played.length = 0;
  vi.stubGlobal('AudioContext', FakeAudio);
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('试听', () => {
  it('waits for a separate Enter after the input method accepts a word', async () => {
    await open();
    const line = await screen.findByRole('textbox', { name: '试听台词' });
    await change(line, '测试');
    await act(async () => void fireEvent.keyDown(line, { key: 'Enter', isComposing: true }));
    expect(sent('POST', '/voice/preview')).toEqual([]);
    fireEvent.keyDown(line, { key: 'Enter' });
    await waitFor(() => expect(played).toHaveLength(1));
  });

  it('stops the typed line though its box was emptied, and says a new one over it', async () => {
    await open();
    const typed = await screen.findByRole('textbox', { name: '试听台词' });
    await change(typed, '第一句');
    await act(async () => void fireEvent.keyDown(typed, { key: 'Enter' }));
    await waitFor(() => expect(played).toHaveLength(1));
    await change(typed, '第二句');
    await act(async () => void fireEvent.keyDown(typed, { key: 'Enter' }));
    await waitFor(() => expect(played).toHaveLength(2));
    await change(typed, '');
    await click(screen.getByRole('button', { name: '停止' }));
    expect(screen.getByRole('button', { name: '试听' })).toBeTruthy();
  });

  it('synthesizes a typed line once while Enter is held or pressed again', async () => {
    await open();
    const typed = await screen.findByRole('textbox', { name: '试听台词' });
    await change(typed, '第一句');
    await act(async () => {
      fireEvent.keyDown(typed, { key: 'Enter' });
      fireEvent.keyDown(typed, { key: 'Enter', repeat: true });
    });
    await waitFor(() => expect(played).toHaveLength(1));
    expect(sent('POST', '/voice/preview')).toHaveLength(1);
    await act(async () => void fireEvent.keyDown(typed, { key: 'Enter', repeat: true }));
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy();
  });

  it('says a line again in the emotion picked while it was being synthesized', async () => {
    const held: MockRoute = { method: 'POST', path: '/voice/preview', handler: () => new Promise(() => {}) };
    await open({ provider: 'breeze_cpp', routes: [held] });
    await screen.findByRole('list', { name: '语音记录' });
    await click(line('早安'));
    await waitFor(() => expect(sent('POST', '/voice/preview')).toHaveLength(1));
    await click(screen.getByRole('button', { name: /试听情绪/ }));
    await click(screen.getByRole('option', { name: '开心' }));
    await click(line('早安'));
    await waitFor(() => expect(sent('POST', '/voice/preview')).toHaveLength(2));
    expect(sent('POST', '/voice/preview')[1]).toMatchObject({ emotion: 'happy' });
  });

  it('synthesizes a clicked line with the values shown and plays it once, then from the cache', async () => {
    await open();
    await toCfg();
    await click(screen.getByRole('button', { name: /^高级参数/ }));
    await change(screen.getByRole('slider', { name: '随机性' }), '1');
    await click(tab('语音记录'));
    await click(line('早安'));
    await waitFor(() => expect(playing('早安')).toBe(true));
    const asked = sent('POST', '/voice/preview') as Array<{ character: string; text: string; tuning: WireVoiceTuning }>;
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ character: 'si', text: '早上好。今天的日程我已经过一遍了。', tuning: { temperature: 1, top_k: null } });
    expect(within(line('早安')).getByText('已缓存')).toBeTruthy();
    await click(line('被点击'));
    await waitFor(() => expect(playing('被点击')).toBe(true));
    expect(playing('早安')).toBe(false);
    // Back to 早安: played from the cache, no second request.
    await click(line('早安'));
    expect(playing('早安')).toBe(true);
    expect(sent('POST', '/voice/preview')).toHaveLength(2);
  });
});

describe('试听 that fails', () => {
  it.each([['bad_stream', '音频流损坏'], ['http_401', '语音服务拒绝了令牌，请在「功能 › 语音」检查令牌'], ['no_voice', '当前角色没有声线']])('says why as the other surfaces do (%s)', async (reason, why) => {
    const toast = vi.fn();
    const failed: MockRoute = { method: 'POST', path: '/voice/preview', handler: () => ({ status: 200, body: { ok: false, reason, first_audio_ms: null, total_ms: null, audio_ms: null, rtf: null, sample_rate: null, pcm_base64: null } }) };
    await open({ provider: 'gsv_api', toast, routes: [failed] });
    await screen.findByRole('list', { name: '语音记录' });
    await click(line('早安'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(`试听失败：${why}`, { severity: 'danger' }));
  });
});

describe('Breeze without its model', () => {
  it('says nothing of it while another engine speaks, though the settings page has read the models', async () => {
    const none: MockRoute = { method: 'GET', path: '/voice/models', handler: () => ({ status: 200, body: { models: [], current: null, job: null } }) };
    const client = createQueryClient();
    client.setQueryData(MODELS_KEY, { models: [], current: null, job: null });
    await open({ routes: [none], client });
    await toCfg();
    expect(screen.queryByText('未下载模型')).toBeNull();
  });

  it('says the model is not downloaded where it would say 可用, and in a preview that fails', async () => {
    const toast = vi.fn();
    const none: MockRoute = { method: 'GET', path: '/voice/models', handler: () => ({ status: 200, body: { models: [], current: null, job: null } }) };
    const off: MockRoute = { method: 'POST', path: '/voice/preview', handler: () => ({ status: 503, body: { error: 'no_tts' } }) };
    await open({ provider: 'breeze_cpp', toast, routes: [none, off] });
    await screen.findByRole('list', { name: '语音记录' });
    await click(line('早安'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('试听失败：尚未安装 Breeze 语音模型，请在「功能 › 语音」中下载或导入', { severity: 'danger' }));
    await click(tab('声线'));
    expect(await screen.findByText('未下载模型')).toBeTruthy();
    expect(screen.queryByText('可用')).toBeNull();
  });
});

describe('声音输出设备', () => {
  const devices = [['default', 'Default - Speakers (Built-in)'], ['a1', 'Speakers (Built-in)'], ['b2', 'AirPods Pro (Bluetooth)']]
    .map(([deviceId, label]) => ({ kind: 'audiooutput', deviceId, label }));

  it.each([['the chosen one', 'AirPodsPro-output', 'b2'], ['the system default once the chosen one is unplugged', 'gone', '']])('a preview plays on %s', async (_, soundOutput, sink) => {
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { mediaDevices: { enumerateDevices: async () => devices } }));
    await open({ saved: { soundOutput } });
    await screen.findByRole('list', { name: '语音记录' });
    await click(line('早安'));
    await waitFor(() => expect(played).toHaveLength(1));
    expect(played[0]!.sinkId).toBe(sink);
  });
});

describe('声线 saves as it changes', () => {
  it('stores a loudness change at once when the pane closes, the slider still settling', async () => {
    await open({ tab: 'cfg' });
    await change(await screen.findByRole('slider', { name: '响度补偿' }), '6');
    expect(puts()).toEqual([]);
    cleanup();
    expect(puts()).toEqual([{ tuning: { ...UNSET_TUNING, loudness_db: 6 } }]);
  });

  it('stores a loudness change once it settles, and 试听 plays the same clip louder', async () => {
    await open({ saved: { voice_volume: 0.5 } });
    await screen.findByRole('list', { name: '语音记录' });
    await click(line('早安'));
    await waitFor(() => expect(played).toHaveLength(1));
    await click(line('早安'));
    await click(tab('声线'));
    await change(screen.getByRole('slider', { name: '响度补偿' }), '6');
    await waitFor(() => expect(puts()).toEqual([{ tuning: { ...UNSET_TUNING, loudness_db: 6 } }]));
    await click(tab('语音记录'));
    await click(line('早安'));
    await waitFor(() => expect(played).toHaveLength(2));
    const [amp] = played[1]!.source.to as [AudioNode];
    expect(amp.gain?.value).toBeCloseTo(0.5 * 10 ** (6 / 20), 10);
    expect(sent('POST', '/voice/preview')).toHaveLength(1);
  });

  it('puts the old value back and says why when a save is refused', async () => {
    const toast = vi.fn();
    await open({ tab: 'cfg', toast, routes: [{ method: 'PUT', path: '/characters/:character_id/voice', handler: () => ({ status: 500, body: { error: 'disk_full' } }) }] });
    const slider = (await screen.findByRole('slider', { name: '响度补偿' })) as HTMLInputElement;
    await change(slider, '6');
    expect(slider.value).toBe('6');
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^保存声线失败：./), { severity: 'danger', about: [expect.stringMatching(/^voice:/)] }));
    expect(slider.value).toBe('0');
  });

  it('keeps the notice of a refused save while another value is saved', async () => {
    let down = true;
    const route: MockRoute = { method: 'PUT', path: '/characters/:character_id/voice', handler: ({ body }) => (down ? { status: 500, body: { error: 'disk_full' } } : { status: 200, body: { gsv_api: null, openai_speech: null, ...(body as object) } }) };
    await open({ tab: 'cfg', toast: pushToast, routes: [route] });
    render(<ToastHost />);
    const notice = () => screen.queryByText(/^保存声线失败：/);
    await change(await screen.findByRole('slider', { name: '响度补偿' }), '6');
    await waitFor(() => expect(notice()).not.toBeNull());
    down = false;
    await click(screen.getByRole('button', { name: /^高级参数/ }));
    await change(screen.getByRole('slider', { name: '随机性' }), '1');
    await waitFor(() => expect(puts()).toHaveLength(2));
    await act(async () => {});
    expect(notice()).not.toBeNull();
    await change(screen.getByRole('slider', { name: '响度补偿' }), '6');
    await waitFor(() => expect(notice()).toBeNull());
  });
});

describe('内置 GPT-SoVITS', () => {
  it('offers 随机性 and 候选范围 only, and 恢复默认 leaves a service\'s saved steps as they are', async () => {
    const tuning = { ...UNSET_TUNING, top_k: 30, sample_steps: 16 };
    const defaults = { temperature: 1, top_k: 15, sample_steps: null, cfg_rate: null };
    const profile = { defaults, default_reference_id: 'calm', references: [{ id: 'calm', duration_s: 5.9, text: '平静地说。' }], version: '1' };
    const body = { tuning, gsv_api: null, openai_speech: null, language: 'zh', service: { profiles: [profile], reason: null }, openai_voices: [] };
    await open({ tab: 'cfg', provider: 'gsv_cpp', routes: [{ method: 'GET', path: '/characters/:character_id/voice', handler: () => ({ status: 200, body }) }] });
    await click(await screen.findByRole('button', { name: /^高级参数/ }));
    expect(screen.queryByText('采样步数')).toBeNull();
    expect(screen.queryByText('引导强度')).toBeNull();
    await click(screen.getAllByRole('button', { name: '恢复默认' }).find((b) => b.ariaDisabled !== 'true')!);
    expect(puts().at(-1)).toEqual({ tuning: { ...UNSET_TUNING, sample_steps: 16 } });
  });
});

describe('声线 without a service', () => {
  it('reads nothing of her voice from agentd while the voice plug-in is off', async () => {
    setPlugins({ 'plugins.voice': false });
    onTestFinished(() => setPlugins({}));
    await open();
    await screen.findByRole('status', { name: '语音' });
    await act(async () => {});
    expect(sent('GET', '/characters/si/voice')).toEqual([]);
  });
});

describe('参考音频', () => {
  it('does not stop a line played after it was asked for when it answers late', async () => {
    const answers: Array<() => void> = [];
    await open({ provider: 'gsv_cpp', routes: [{ method: 'GET', path: '/voice/reference', handler: () => new Promise((r) => answers.push(() => r({ status: 200, body: { sample_rate: 24000, pcm_base64: 'AAAAAA==' } }))) }] });
    await screen.findByRole('list', { name: '语音记录' });
    await click(tab('声线'));
    await click(await screen.findByRole('button', { name: '播放参考音频' }));
    await click(tab('语音记录'));
    await click(line('早安'));
    await waitFor(() => expect(playing('早安')).toBe(true));
    await act(async () => answers[0]!());
    expect(playing('早安')).toBe(true);
  });
});

describe('声线 tab on each voice interface', () => {
  it('OpenAI 兼容接口: a voice without a model name stays on the page and is not sent, other rows are', async () => {
    await open({ tab: 'cfg', provider: 'openai_speech' });
    const model = await screen.findByRole('textbox', { name: '模型' });
    await change(model, 'kokoro');
    await act(async () => void fireEvent.blur(model));
    expect(puts().at(-1)!.openai_speech).toEqual({ model: 'kokoro', voice: '' });
    await change(model, ' ');
    await act(async () => void fireEvent.blur(model));
    await change(screen.getByRole('slider', { name: '响度补偿' }), '6');
    await waitFor(() => expect(puts().at(-1)!.tuning.loudness_db).toBe(6));
    expect(puts().filter((b) => b.openai_speech != null)).toHaveLength(1);
    expect(box('模型').value).toBe(' ');
    expect(screen.getByRole('group', { name: '模型' }).textContent).toContain('请填写模型名称');
  });

  it('GPT-SoVITS 接口: keeps what is typed while the field before it is stored, and stores none once 恢复默认 empties it', async () => {
    let answer!: () => void;
    let api: unknown = null;
    const record = () => ({ tuning: UNSET_TUNING, gsv_api: api, openai_speech: null });
    const read: MockRoute = { method: 'GET', path: '/characters/:character_id/voice', handler: () => ({ status: 200, body: { ...record(), language: 'zh', service: { profiles: [], reason: null }, openai_voices: [] } }) };
    const slow: MockRoute = {
      method: 'PUT',
      path: '/characters/:character_id/voice',
      handler: ({ body }) => new Promise((ok) => (answer = () => ((api = (body as { gsv_api: unknown }).gsv_api), ok({ status: 200, body: record() })))),
    };
    await open({ tab: 'cfg', provider: 'gsv_api', routes: [read, slow] });
    await screen.findByRole('group', { name: '接口' });
    await change(box('GPT 权重'), 'si-e20.ckpt');
    expect(puts()).toEqual([]);
    await act(async () => void fireEvent.blur(box('GPT 权重')));
    await change(box('SoVITS 权重'), 'si_e9.pth');
    await act(async () => answer());
    expect([box('GPT 权重').value, box('SoVITS 权重').value]).toEqual(['si-e20.ckpt', 'si_e9.pth']);
    await act(async () => void fireEvent.blur(box('SoVITS 权重')));
    expect(puts().at(-1)!.gsv_api).toEqual({ gpt_weights: 'si-e20.ckpt', sovits_weights: 'si_e9.pth', ref_audio_path: '', prompt_text: '', prompt_lang: 'zh' });
    await click(screen.getAllByRole('button', { name: '恢复默认' })[0]!);
    expect(puts().at(-1)!.gsv_api).toBeNull();
  });

  it('after a voice change, synthesizes only the latest choice and leaves the old clip behind', async () => {
    let saved!: () => void;
    const slow: MockRoute = {
      method: 'PUT',
      path: '/characters/:character_id/voice',
      handler: ({ body }) => new Promise((resolve) => (saved = () => resolve({ status: 200, body }))),
    };
    await open({ provider: 'gsv_api', routes: [slow] });
    await screen.findByRole('list', { name: '语音记录' });
    await click(line('早安'));
    await waitFor(() => expect(playing('早安')).toBe(true));
    await click(line('早安'));
    await click(tab('声线'));
    await change(box('GPT 权重'), 'si-e20.ckpt');
    await click(tab('语音记录'));
    await click(line('被点击'));
    await click(line('早安'));
    expect(playing('早安')).toBe(false);
    await act(async () => saved());
    await waitFor(() => expect(playing('早安')).toBe(true));
    const previews = sent('POST', '/voice/preview') as Array<{ text: string }>;
    expect(previews.map((r) => r.text)).toEqual([previews[0]!.text, previews[0]!.text]);
  });
});
