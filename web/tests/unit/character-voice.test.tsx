import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { SettingValue } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireVoiceTuning } from '../../src/domain/wire';
import type { MockRoute } from '../../src/mock/types';
import { VoicePane } from '../../src/pages/character/VoicePane';
import type { Toast } from '../../src/shell/feedback';
import { setPlugins } from '../../src/shell/plugins';
import { FakeAudio, UNSET_TUNING, played, type AudioNode } from './fakeAudio';

const noop = () => {};

const sent = (method: string, path: string) =>
  vi.mocked(window.agenticComplex!.agentd.request).mock.calls.filter(([m, p]) => m === method && String(p).startsWith(path)).map(([, , body]) => body);

/** The pane on `provider` (config.json's voiceProvider), the 口型同步接口 unless said. */
async function open({ toast = noop, tab, provider = 'gsv_remote', saved = {}, routes = [] }: { toast?: Toast; tab?: 'cfg'; provider?: string; saved?: Record<string, unknown>; routes?: MockRoute[] } = {}) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
  await window.agenticComplex.settings.save({ voiceProvider: provider, ...saved } as Record<string, SettingValue>);
  vi.spyOn(window.agenticComplex.agentd, 'request');
  render(
    <StrictMode>
      <QueryClientProvider client={createQueryClient()}>
        <VoicePane character="si" toast={toast} {...(tab ? { tab } : {})} />
      </QueryClientProvider>
    </StrictMode>,
  );
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const change = (el: Element, value: string) => act(async () => void fireEvent.change(el, { target: { value } }));
const foot = () => within(screen.getByRole('group', { name: '声线改动' }));
/** 应用, and the PUT it sent once the draft is gone. */
const apply = async () => {
  await click(foot().getByRole('button', { name: '应用' }));
  await waitFor(() => expect(screen.queryByRole('group', { name: '声线改动' })).toBeNull());
  return sent('PUT', '/characters/si/voice').at(-1);
};
const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });
const line = (label: string) => within(screen.getByRole('list', { name: '语音记录' })).getByRole('button', { name: new RegExp(label) });
/** Whether the line's clip plays now (its row keeps the yellow frame after it ends: aria-pressed is the line last pressed). */
const playing = (label: string) => line(label).closest('[data-line]')!.hasAttribute('data-playing');
const toCfg = async () => {
  await screen.findByRole('list', { name: '语音记录' });
  await click(tab('声线'));
  await screen.findByRole('radiogroup', { name: '档位' });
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
  it('synthesizes a clicked line with the draft tuning and plays it once, then from the cache', async () => {
    await open();
    await toCfg();
    await click(within(screen.getByRole('radiogroup', { name: '尾音处理' })).getByRole('radio', { name: '关' }));
    await click(tab('语音记录'));
    await click(line('早安'));
    await waitFor(() => expect(playing('早安')).toBe(true));
    const asked = sent('POST', '/voice/preview') as Array<{ character: string; text: string; tuning: WireVoiceTuning }>;
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ character: 'si', text: '早上好。今天的日程我已经过一遍了。', tuning: { postprocess: 'none', profile: null } });
    expect(within(line('早安')).getByText('已缓存')).toBeTruthy();
    await click(line('被点击'));
    await waitFor(() => expect(playing('被点击')).toBe(true));
    expect(playing('早安')).toBe(false);
    // Back to 早安: played from the cache, no second request.
    await click(line('早安'));
    expect(playing('早安')).toBe(true);
    expect(sent('POST', '/voice/preview')).toHaveLength(2);
    // 已保存 listens with the saved tuning.
    await click(within(screen.getByRole('radiogroup', { name: '试听使用' })).getByRole('radio', { name: '已保存' }));
    await click(line('深夜'));
    await waitFor(() => expect(sent('POST', '/voice/preview')).toHaveLength(3));
    expect((sent('POST', '/voice/preview')[2] as { tuning: WireVoiceTuning }).tuning.postprocess).toBeNull();
  });
});

describe('声线 draft', () => {
  it('clears 采样步数 and 引导强度 on a profile switch, and 应用 PUTs the whole tuning', async () => {
    await open();
    await toCfg();
    await click(screen.getByRole('button', { name: /^高级参数/ }));
    // The sliders show the profile's defaults.
    expect((screen.getByRole('slider', { name: '采样步数' }) as HTMLInputElement).value).toBe('4');
    await change(screen.getByRole('slider', { name: '随机性' }), '1');
    await change(screen.getByRole('slider', { name: '采样步数' }), '10');
    await change(screen.getByRole('slider', { name: '引导强度' }), '1.5');
    expect(screen.getByRole('group', { name: '声线改动' }).textContent).toContain('3');
    await click(screen.getByRole('radio', { name: '细腻 dev' }));
    // The new profile's own steps and guidance.
    expect((screen.getByRole('slider', { name: '采样步数' }) as HTMLInputElement).value).toBe('32');
    expect((screen.getByRole('slider', { name: '引导强度' }) as HTMLInputElement).value).toBe('0.7');
    expect(await apply()).toEqual({ tuning: { ...UNSET_TUNING, profile: 'dev', temperature: 1 } });
    // agentd refuses the default profile's own id.
    await click(screen.getByRole('radio', { name: '快速 turbo' }));
    expect(await apply()).toEqual({ tuning: { ...UNSET_TUNING, temperature: 1 } });
  });
});

describe('响度补偿', () => {
  it('is a dB slider of the draft that 应用 saves, and 试听 plays through a gain of 语音音量 times it', async () => {
    await open({ saved: { voice_volume: 0.5 } });
    await toCfg();
    const slider = screen.getByRole('slider', { name: '响度补偿' }) as HTMLInputElement;
    await change(slider, '6');
    // The draft's loudness is heard at once; the clip itself is synthesized without it.
    await click(tab('语音记录'));
    await click(line('早安'));
    await waitFor(() => expect(played).toHaveLength(1));
    const [{ source, destination }] = played as [(typeof played)[number]];
    const [amp] = source.to as [AudioNode];
    expect(amp.gain?.value).toBeCloseTo(0.5 * 10 ** (6 / 20), 10);
    expect(amp.to).toEqual([destination]);
    expect((sent('POST', '/voice/preview')[0] as { tuning: WireVoiceTuning }).tuning.loudness_db).toBe(6);
    expect(await apply()).toEqual({ tuning: { ...UNSET_TUNING, loudness_db: 6 } });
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

describe('声线包', () => {
  const packRow = () => screen.getByRole('group', { name: '声线包' });

  it('plays a line again with the imported pack, not the clip of the one before, though its version is the same', async () => {
    const toast = vi.fn();
    await open({ toast });
    await screen.findByRole('list', { name: '语音记录' });
    await click(line('早安'));
    await waitFor(() => expect(within(line('早安')).getByText('已缓存')).toBeTruthy());
    await click(tab('声线'));
    await click(within(packRow()).getByRole('button', { name: '导入' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已导入声线包 20261130.1'));
    await click(tab('语音记录'));
    expect(within(line('早安')).queryByText('已缓存')).toBeNull();
    // The first click stops the clip still playing.
    await click(line('早安'));
    await click(line('早安'));
    await waitFor(() => expect(sent('POST', '/voice/preview')).toHaveLength(2));
  });
});

describe('声线 tab on each voice interface', () => {
  const box = (name: string) => screen.getByRole('textbox', { name }) as HTMLInputElement;

  it('OpenAI 兼容接口: 应用 waits for a model name', async () => {
    await open({ tab: 'cfg', provider: 'openai_speech' });
    await screen.findByRole('group', { name: '模型' });
    await change(box('模型'), ' ');
    expect(screen.getByRole('group', { name: '模型' }).textContent).toContain('请填写模型名称');
    await click(foot().getByRole('button', { name: '应用' }));
    expect(sent('PUT', '/characters/si/voice')).toEqual([]);
  });

  it('keeps what was typed while 应用 saved, and clears only what it sent', async () => {
    let done!: () => void;
    let api: unknown = { gpt_weights: 'GPT_weights_v2/si-e15.ckpt', sovits_weights: 'SoVITS_weights_v2/si_e8_s400.pth', ref_audio_path: '/data/ref/si_calm.wav', prompt_text: '', prompt_lang: 'zh' };
    const record = () => ({ tuning: UNSET_TUNING, gsv_api: api, openai_speech: null });
    const read: MockRoute = { method: 'GET', path: '/characters/:character_id/voice', handler: () => ({ status: 200, body: { ...record(), language: 'zh', service: { profiles: [], reason: null }, openai_voices: [] } }) };
    const slow: MockRoute = {
      method: 'PUT',
      path: '/characters/:character_id/voice',
      handler: ({ body }) => new Promise((ok) => (done = () => ((api = (body as { gsv_api: unknown }).gsv_api), ok({ status: 200, body: record() })))),
    };
    await open({ tab: 'cfg', provider: 'gsv_api', routes: [read, slow] });
    await screen.findByRole('group', { name: '接口' });
    await change(box('GPT 权重'), 'GPT_weights_v2/si-e20.ckpt');
    await click(foot().getByRole('button', { name: '应用' }));
    await change(box('SoVITS 权重'), 'SoVITS_weights_v2/si_e9.pth');
    await act(async () => done());
    await waitFor(() => expect(box('GPT 权重').value).toBe('GPT_weights_v2/si-e20.ckpt'));
    expect(box('SoVITS 权重').value).toBe('SoVITS_weights_v2/si_e9.pth');
    expect(screen.getByRole('group', { name: '声线改动' }).textContent).toContain('1');
  });
});
