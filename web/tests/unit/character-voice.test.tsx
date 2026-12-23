import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { OPEN_HELP } from '../../src/features/help';
import type { WireVoiceProfile, WireVoiceTuning } from '../../src/domain/wire';
import { MOTIONS } from '../../src/mock/character';
import type { MockRoute } from '../../src/mock/types';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';
import { pageProps } from './operatorPage';
import { setPlugins } from '../../src/shell/plugins';
import { FakeAudio, UNSET_TUNING, audios, played, type AudioNode } from './fakeAudio';

const noop = () => {};

const props: OperatorProps = {
  ...pageProps,
  roster: [
    { id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: [] },
    { id: 'voice_a', name: '示例甲', en: 'VOICE_A', active: false, voice: false, appearances: [] },
  ],
  current: 'si',
  sw: { state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop },
  offline: false,
  backoff: null,
  onRestart: noop,
  actions: MOTIONS,
  motionsError: null,
  onRetryMotions: noop,
  charState: null,
  toast: noop,
  pane: 'voice',
};

const sent = (method: string, path: string) =>
  vi.mocked(window.agenticComplex!.agentd.request).mock.calls.filter(([m, p]) => m === method && String(p).startsWith(path)).map(([, , body]) => body);

/** The pane on `provider` (config.json's voiceProvider), the 口型同步接口 unless said. */
async function open(over: Partial<OperatorProps> = {}, routes: MockRoute[] = [], setup?: (b: AgenticComplexBridge) => void, provider = 'gsv_remote', saved: Record<string, unknown> = {}) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
  vi.spyOn(window.agenticComplex.agentd, 'request');
  const settings = window.agenticComplex.settings;
  const read = settings.read.bind(settings);
  vi.spyOn(settings, 'read').mockImplementation(async () => {
    const r = await read();
    return { ...r, saved: { ...r.saved, voiceProvider: provider, ...saved } };
  });
  setup?.(window.agenticComplex);
  render(
    <StrictMode>
      <QueryClientProvider client={createQueryClient()}>
        <Operator {...props} {...over} />
      </QueryClientProvider>
    </StrictMode>,
  );
}

/** One profile of a pack installed without a version. */
const PROFILE: WireVoiceProfile = { id: '', variant: 'v5turbo', postprocess: 'fix', defaults: { temperature: 0.7, top_k: 5, sample_steps: 4, cfg_rate: 0 }, default_reference_id: null, references: [], version: null };

const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });
const line = (label: string) => within(screen.getByRole('list', { name: '语音记录' })).getByRole('button', { name: new RegExp(label) });
/** Whether the line's clip plays now (its row keeps the yellow frame after it ends: aria-pressed is the line last pressed). */
const playing = (label: string) => line(label).closest('[data-line]')!.hasAttribute('data-playing');
const toCfg = async () => {
  await screen.findByRole('list', { name: '语音记录' });
  await act(async () => void fireEvent.click(tab('声线')));
  await screen.findByRole('radiogroup', { name: '档位' });
};

beforeEach(() => {
  played.length = 0;
  audios.length = 0;
  vi.stubGlobal('AudioContext', FakeAudio);
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('试听', () => {
  it('still marks a played line 已缓存 and plays it without a request when the pane is opened again', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await window.agenticComplex.settings.save({ voiceProvider: 'gsv_cpp' });
    vi.spyOn(window.agenticComplex.agentd, 'request');
    const client = createQueryClient();
    const at = (pane: OperatorProps['pane']) => (
      <QueryClientProvider client={client}>
        <Operator {...props} pane={pane} />
      </QueryClientProvider>
    );
    const view = render(at('voice'));
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(within(line('早安')).getByText('已缓存')).toBeTruthy());
    view.rerender(at('overview'));
    await waitFor(() => expect(screen.queryByRole('list', { name: '语音记录' })).toBeNull());
    view.rerender(at('voice'));
    await screen.findByRole('list', { name: '语音记录' });
    expect(within(line('早安')).getByText('已缓存')).toBeTruthy();
    expect(within(line('被点击')).queryByText('已缓存')).toBeNull();
    await act(async () => void fireEvent.click(line('早安')));
    expect(playing('早安')).toBe(true);
    expect(sent('POST', '/voice/preview')).toHaveLength(1);
  });

  it('marks a line played through built-in Breeze 已缓存', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    vi.spyOn(window.agenticComplex.agentd, 'request');
    render(
      <QueryClientProvider client={createQueryClient()}>
        <Operator {...props} />
      </QueryClientProvider>,
    );
    // Pressed before her Breeze reference and model are read.
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(playing('早安')).toBe(true));
    await waitFor(() => expect(within(line('早安')).getByText('已缓存')).toBeTruthy());
    await act(async () => void fireEvent.click(line('早安')));
    await act(async () => void fireEvent.click(line('早安')));
    expect(playing('早安')).toBe(true);
    expect(sent('POST', '/voice/preview')).toHaveLength(1);
  });

  it('does not mark a Breeze line 已缓存 when her tuning changed while it was synthesized', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    const agentd = window.agenticComplex.agentd;
    const real = agentd.request.bind(agentd);
    let release = noop;
    vi.spyOn(agentd, 'request').mockImplementation((m, p, b) =>
      p === '/voice/preview' ? new Promise((res) => (release = () => void real(m, p, b).then(res))) : real(m, p, b),
    );
    const client = createQueryClient();
    render(
      <QueryClientProvider client={client}>
        <Operator {...props} />
      </QueryClientProvider>,
    );
    await screen.findByRole('list', { name: '语音记录' });
    const tuning = ['character', 'voice', 'si', 'breeze', 'tuning'];
    await waitFor(() => expect(client.getQueryData(tuning)).toBeTruthy());
    await waitFor(() => expect(client.getQueryData(['character', 'voice', 'si', 'breeze', 'references', 'zh'])).toBeTruthy());
    await waitFor(() => expect(client.getQueryData(['voice', 'models'])).toBeTruthy());
    await act(async () => void fireEvent.click(line('早安')));
    // A 声线 slider's saved tuning lands while the line is still synthesizing.
    // The query cache tells the pane on a later timer tick, so each step lets one pass.
    const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));
    await act(async () => void client.setQueryData<{ tuning: object }>(tuning, (old) => old && { ...old, tuning: { ...old.tuning, temperature: 0.9 } }));
    await settle();
    await act(async () => release());
    await waitFor(() => expect(playing('早安')).toBe(true));
    await settle();
    expect(within(line('早安')).queryByText('已缓存')).toBeNull();
    await act(async () => void fireEvent.click(line('早安')));
    await act(async () => void fireEvent.click(line('早安')));
    expect(sent('POST', '/voice/preview')).toHaveLength(2);
  });

  it('drops the clips a few minutes after the pane closes', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await window.agenticComplex.settings.save({ voiceProvider: 'gsv_cpp' });
    const client = createQueryClient();
    const at = (pane: OperatorProps['pane']) => (
      <QueryClientProvider client={client}>
        <Operator {...props} pane={pane} />
      </QueryClientProvider>
    );
    const view = render(at('voice'));
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(within(line('早安')).getByText('已缓存')).toBeTruthy());
    const clips = () => client.getQueryCache().find({ queryKey: ['character', 'voice', 'si', 'clips'], exact: true });
    expect(clips()).toBeDefined();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    await act(async () => void view.rerender(at('overview')));
    expect(screen.queryByRole('list', { name: '语音记录' })).toBeNull();
    act(() => void vi.advanceTimersByTime(10 * 60_000));
    expect(clips()).toBeUndefined();
  });

  it('keeps only the newest clips while the pane stays open', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    vi.spyOn(window.agenticComplex.agentd, 'request');
    render(
      <QueryClientProvider client={createQueryClient()}>
        <Operator {...props} />
      </QueryClientProvider>,
    );
    await screen.findByRole('list', { name: '语音记录' });
    const box = screen.getByRole('textbox', { name: '试听台词' });
    const ask = async (text: string) => {
      const n = sent('POST', '/voice/preview').length;
      await act(async () => void fireEvent.change(box, { target: { value: text } }));
      await act(async () => void fireEvent.keyDown(box, { key: 'Enter' }));
      // Stopped at once: a clip playing redraws its progress every frame.
      const stop = await screen.findByRole('button', { name: '停止' });
      await act(async () => void fireEvent.click(stop));
      return sent('POST', '/voice/preview').length - n;
    };
    expect(await ask('第0句')).toBe(1);
    expect(await ask('第0句')).toBe(0);
    for (let i = 1; i <= 20; i++) expect(await ask(`第${i}句`)).toBe(1);
    expect(await ask('第0句')).toBe(1);
  }, 15_000);

  it('synthesizes a clicked line with the draft tuning and plays it once, then from the cache', async () => {
    await open();
    await toCfg();
    await act(async () => void fireEvent.click(within(screen.getByRole('radiogroup', { name: '尾音处理' })).getByRole('radio', { name: '关' })));
    await act(async () => void fireEvent.click(tab('语音记录')));
    // A draft: 已保存 / 改动后 picks the tuning to listen with.
    expect(within(screen.getByRole('radiogroup', { name: '试听使用' })).getByRole('radio', { name: '改动后' }).getAttribute('aria-checked')).toBe('true');
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(playing('早安')).toBe(true));
    const asked = sent('POST', '/voice/preview') as Array<{ character: string; text: string; tuning: WireVoiceTuning }>;
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ character: 'si', text: '早上好。今天的日程我已经过一遍了。', tuning: { postprocess: 'none', profile: null } });
    expect(within(line('早安')).getByText('已缓存')).toBeTruthy();
    // Another line stops the first and takes the yellow frame.
    await act(async () => void fireEvent.click(line('被点击')));
    await waitFor(() => expect(playing('被点击')).toBe(true));
    expect(playing('早安')).toBe(false);
    expect(line('早安').getAttribute('aria-pressed')).toBe('false');
    expect(line('被点击').getAttribute('aria-pressed')).toBe('true');
    // Back to 早安: played from the cache, no second request.
    await act(async () => void fireEvent.click(line('早安')));
    expect(playing('早安')).toBe(true);
    expect(sent('POST', '/voice/preview')).toHaveLength(2);
    // 已保存 listens with the saved tuning.
    await act(async () => void fireEvent.click(within(screen.getByRole('radiogroup', { name: '试听使用' })).getByRole('radio', { name: '已保存' })));
    await act(async () => void fireEvent.click(line('深夜')));
    await waitFor(() => expect(sent('POST', '/voice/preview')).toHaveLength(3));
    expect((sent('POST', '/voice/preview')[2] as { tuning: WireVoiceTuning }).tuning.postprocess).toBeNull();
  });

  it('lets the audio output rest once a clip has ended or been stopped, and plays the next clip through it again', async () => {
    await open();
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(playing('早安')).toBe(true));
    const audio = audios.at(-1)!;
    await act(async () => (played.at(-1)!.source as unknown as { onended: () => void }).onended());
    expect(playing('早安')).toBe(false);
    expect(audio.state).toBe('suspended');
    // From the cache: the stop that comes before it and the play are one click.
    await act(async () => void fireEvent.click(line('早安')));
    expect(playing('早安')).toBe(true);
    expect(audio.state).toBe('running');
    await act(async () => void fireEvent.click(line('早安')));
    expect(playing('早安')).toBe(false);
    expect(audio.state).toBe('suspended');
    expect(audios.filter((a) => a.state === 'running')).toEqual([]);
  });
});

describe('声线 draft', () => {
  it('clears 采样步数 and 引导强度 on a profile switch, and 应用 PUTs the whole tuning', async () => {
    await open();
    await toCfg();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /^高级参数/ })));
    // The sliders show the profile's defaults.
    expect((screen.getByRole('slider', { name: '采样步数' }) as HTMLInputElement).value).toBe('4');
    await act(async () => void fireEvent.change(screen.getByRole('slider', { name: '随机性' }), { target: { value: '1' } }));
    await act(async () => void fireEvent.change(screen.getByRole('slider', { name: '采样步数' }), { target: { value: '10' } }));
    await act(async () => void fireEvent.change(screen.getByRole('slider', { name: '引导强度' }), { target: { value: '1.5' } }));
    expect(screen.getByRole('group', { name: '声线改动' }).textContent).toContain('3');
    await act(async () => void fireEvent.click(screen.getByRole('radio', { name: '细腻 dev' })));
    // The new profile's own steps and guidance.
    expect((screen.getByRole('slider', { name: '采样步数' }) as HTMLInputElement).value).toBe('32');
    expect((screen.getByRole('slider', { name: '引导强度' }) as HTMLInputElement).value).toBe('0.7');
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await waitFor(() => expect(screen.queryByRole('group', { name: '声线改动' })).toBeNull());
    expect(sent('PUT', '/characters/si/voice')).toEqual([
      { tuning: { profile: 'dev', postprocess: null, reference_id: null, temperature: 1, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null } },
    ]);
  });

  it('saves the default profile picked again after a named one as no profile, which agentd takes', async () => {
    await open();
    await toCfg();
    const apply = () => act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await act(async () => void fireEvent.click(screen.getByRole('radio', { name: '细腻 dev' })));
    await apply();
    await waitFor(() => expect(sent('PUT', '/characters/si/voice')).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('radio', { name: '细腻 dev' }).getAttribute('aria-checked')).toBe('true'));
    await act(async () => void fireEvent.click(screen.getByRole('radio', { name: '快速 turbo' })));
    await apply();
    await waitFor(() => expect(sent('PUT', '/characters/si/voice')).toHaveLength(2));
    expect((sent('PUT', '/characters/si/voice')[1] as { tuning: WireVoiceTuning }).tuning.profile).toBeNull();
  });
});

describe('响度补偿', () => {
  it('is a dB slider of the draft that 应用 saves, and 试听 plays through a gain of 语音音量 times it', async () => {
    await open({}, [], undefined, 'gsv_remote', { voice_volume: 0.5 });
    await toCfg();
    const slider = screen.getByRole('slider', { name: '响度补偿' }) as HTMLInputElement;
    expect([slider.min, slider.max, slider.step, slider.getAttribute('aria-valuetext')]).toEqual(['-12', '12', '0.5', '0.0dB']);
    expect(screen.getByRole('group', { name: '响度补偿' }).textContent).toContain('单独调节此角色的音量增益（-12 至 +12 dB），用于平衡不同角色间的响度差异');
    await act(async () => void fireEvent.change(slider, { target: { value: '6' } }));
    expect(slider.getAttribute('aria-valuetext')).toBe('6.0dB');
    // The draft's loudness is heard at once; the clip itself is synthesized without it.
    await act(async () => void fireEvent.click(tab('语音记录')));
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(played).toHaveLength(1));
    const [{ source, destination }] = played as [(typeof played)[number]];
    const [amp] = source.to as [AudioNode];
    expect(amp.gain?.value).toBeCloseTo(0.5 * 10 ** (6 / 20), 10);
    expect(amp.to).toEqual([destination]);
    expect((sent('POST', '/voice/preview')[0] as { tuning: WireVoiceTuning }).tuning.loudness_db).toBe(6);
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await waitFor(() => expect(screen.queryByRole('group', { name: '声线改动' })).toBeNull());
    expect(sent('PUT', '/characters/si/voice')).toEqual([
      { tuning: { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: 6 } },
    ]);
  });
});

describe('声线 failures', () => {
  it('a refused save shows agentd\'s own sentence when it sent one, else words for the code', async () => {
    const toast = vi.fn();
    let detail: string | undefined = '请填写模型名称：语音服务需要它才能发声';
    const refuse: MockRoute = { method: 'PUT', path: '/characters/:character_id/voice', handler: () => ({ status: 400, body: { error: 'invalid_payload', ...(detail ? { detail } : {}) } }) };
    await open({ toast }, [refuse]);
    await toCfg();
    await act(async () => void fireEvent.change(screen.getByRole('slider', { name: '响度补偿' }), { target: { value: '6' } }));
    // A refused save keeps the draft, so 应用 stays.
    const save = () => act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await save();
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('保存声线失败：请填写模型名称：语音服务需要它才能发声', { severity: 'danger' }));
    detail = undefined;
    toast.mockClear();
    await save();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    const [text] = toast.mock.calls[0]! as [string];
    expect(text.startsWith('保存声线失败：')).toBe(true);
    expect(text).not.toContain('invalid_payload');
  });

  it('a failed 试听 says a base model not ready and where to get it, and no raw error', async () => {
    const toast = vi.fn();
    let noTts = false;
    const notReady: MockRoute = {
      method: 'POST',
      path: '/voice/preview',
      handler: () =>
        noTts
          ? { status: 503, body: { error: 'no_tts' } }
          : { status: 200, body: { ok: false, reason: 'base_not_ready', first_audio_ms: null, total_ms: null, audio_ms: null, rtf: null, sample_rate: null, pcm_base64: null } },
    };
    await open({ toast }, [notReady]);
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('试听失败：语音底模未就绪，请在「功能 › 语音」中下载或导入', { severity: 'danger' }));
    // agentd refuses the call itself when no speech relay runs; its code still says why.
    noTts = true;
    await act(async () => void fireEvent.click(line('久坐提醒')));
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('试听失败：语音合成未启用', { severity: 'danger' }));
    const request = window.agenticComplex!.agentd.request;
    vi.mocked(request).mockRejectedValue(new Error('socket hang up'));
    await act(async () => void fireEvent.click(line('被点击')));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(3));
    const [text] = toast.mock.calls[2]! as [string];
    expect(text.startsWith('试听失败：')).toBe(true);
    expect(text).not.toContain('socket hang up');
  });

  it('a 试听 the OpenAI 兼容接口 refuses names the API Key its field is called, not a token', async () => {
    const toast = vi.fn();
    const voiced: MockRoute = {
      method: 'GET',
      path: '/characters/:character_id/voice',
      handler: () => ({ status: 200, body: { tuning: UNSET_TUNING, language: 'zh', service: { profiles: [], reason: null }, gsv_api: null, openai_speech: { model: 'tts-1', voice: 'alloy' }, openai_voices: [] } }),
    };
    const refused: MockRoute = {
      method: 'POST',
      path: '/voice/preview',
      handler: () => ({ status: 200, body: { ok: false, reason: 'http_401', first_audio_ms: null, total_ms: null, audio_ms: null, rtf: null, sample_rate: null, pcm_base64: null } }),
    };
    await open({ toast }, [voiced, refused], undefined, 'openai_speech');
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('试听失败：API Key 无效', { severity: 'danger' }));
  });

  it('a built-in engine that stops mid-试听 says the try did not finish, that it restarts itself and to press again', async () => {
    const toast = vi.fn();
    const broke: MockRoute = {
      method: 'POST',
      path: '/voice/preview',
      handler: () => ({ status: 200, body: { ok: false, reason: 'unreachable', first_audio_ms: null, total_ms: null, audio_ms: null, rtf: null, sample_rate: null, pcm_base64: null } }),
    };
    await open({ toast }, [broke], undefined, 'breeze_cpp');
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast).toHaveBeenLastCalledWith('这次试听没有完成：语音引擎中断了，它会自动重启，请再试听一次', { severity: 'danger' });
  });

  it('a service down for a cause nobody knows offers to copy the diagnostics beside it, a known one does not', async () => {
    let reason = 'brand_new_reason';
    const read: MockRoute = { method: 'GET', path: '/characters/:character_id/voice', handler: () => ({ status: 200, body: { tuning: UNSET_TUNING, gsv_api: null, openai_speech: null, language: 'zh', service: { profiles: [], reason }, openai_voices: [] } }) };
    let action!: ReturnType<typeof vi.fn>;
    await open({ voiceTab: 'cfg' }, [read], (b) => void (action = vi.spyOn(b.app, 'action').mockResolvedValue(undefined as never) as never));
    const strip = await screen.findByRole('status', { name: '语音合成' });
    expect(strip.textContent).toContain('原因未知');
    await act(async () => void fireEvent.click(within(strip).getByRole('button', { name: '复制诊断信息' })));
    await waitFor(() => expect(action).toHaveBeenCalledWith('copy_diagnostics'));
    cleanup();
    reason = 'unreachable';
    await open({ voiceTab: 'cfg' }, [read]);
    const known = await screen.findByRole('status', { name: '语音合成' });
    expect(known.textContent).not.toContain('原因未知');
    expect(within(known).queryByRole('button', { name: '复制诊断信息' })).toBeNull();
  });

  it('a service down links from its reason to 排障’s 她不说话或没声音', async () => {
    const opened = vi.fn();
    const onOpen = (e: Event) => opened((e as CustomEvent).detail);
    window.addEventListener(OPEN_HELP, onOpen);
    onTestFinished(() => window.removeEventListener(OPEN_HELP, onOpen));
    const read: MockRoute = { method: 'GET', path: '/characters/:character_id/voice', handler: () => ({ status: 200, body: { tuning: UNSET_TUNING, gsv_api: null, openai_speech: null, language: 'zh', service: { profiles: [], reason: 'unreachable' }, openai_voices: [] } }) };
    await open({ voiceTab: 'cfg' }, [read]);
    const strip = await screen.findByRole('status', { name: '语音合成' });
    fireEvent.click(within(strip).getByRole('button', { name: /排障/ }));
    expect(opened).toHaveBeenCalledWith({ entryId: 'no-voice' });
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

describe('声线包', () => {
  const packRow = () => screen.getByRole('group', { name: '声线包' });

  it('plays a line again with the imported pack, not the clip of the one before, though its version is the same', async () => {
    const toast = vi.fn();
    await open({ toast });
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(within(line('早安')).getByText('已缓存')).toBeTruthy());
    await act(async () => void fireEvent.click(tab('声线')));
    await act(async () => void fireEvent.click(within(packRow()).getByRole('button', { name: '导入' })));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已导入声线包 20261130.1'));
    await act(async () => void fireEvent.click(tab('语音记录')));
    expect(within(line('早安')).queryByText('已缓存')).toBeNull();
    // The first click stops the clip still playing.
    await act(async () => void fireEvent.click(line('早安')));
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(sent('POST', '/voice/preview')).toHaveLength(2));
  });

  it('says why an import failed, and nothing for a cancelled panel', async () => {
    const toast = vi.fn();
    await open({ toast });
    await toCfg();
    const importPack = vi.spyOn(window.agenticComplex!.voice, 'importPack');
    const press = () => act(async () => void fireEvent.click(within(packRow()).getByRole('button', { name: '导入' })));
    for (const [reason, text] of [
      ['invalid_pack', '声线包无效，请换一个声线包或重新导出后再导入'],
      ['base_mismatch', '口型同步服务缺少此声线所需的基础模型，请换一个声线包，或在该服务上补齐这个基础模型'],
      ['voice_id_mismatch', '声线包与上传目标不符，请使用为这个声线导出的声线包'],
      ['disk_full', '口型同步服务所在磁盘空间不足，请清理该磁盘后重试'],
      ['unreachable', '无法连接'],
    ]) {
      importPack.mockResolvedValueOnce({ ok: false, reason: reason! });
      await press();
      await waitFor(() => expect(toast).toHaveBeenLastCalledWith(`导入声线包失败：${text}`, { severity: 'danger' }));
    }
    toast.mockClear();
    importPack.mockResolvedValueOnce({ ok: false, reason: 'cancelled' });
    await press();
    await waitFor(() => expect(importPack).toHaveBeenCalledTimes(6));
    expect(toast).not.toHaveBeenCalled();
    // A failure without a code is not shown raw.
    importPack.mockRejectedValueOnce(new Error('socket hang up'));
    await press();
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('导入声线包失败：原因未知', { severity: 'danger' }));
  });
});

describe('声线 tab on each voice interface', () => {
  /** The pane opened by URL on 声线 with `demo`, which picks the fake voice the GET returns. */
  const openCfg = async (provider: string, demo: string) => {
    window.location.hash = `#/character?pane=voice&demo=${demo}`;
    onTestFinished(() => {
      window.location.hash = '';
    });
    await open({ voiceTab: 'cfg' }, [], undefined, provider);
    return screen.findByRole('group', { name: '接口' });
  };
  const rowIds = () => [...document.querySelectorAll('[data-voice-cfg] [role="group"][id^="set-voice_"]')].map((r) => r.id.slice(4));
  const lamp = (row: HTMLElement) => row.querySelector('[data-stub="StatusLamp"]')?.textContent;
  const box = (name: string) => screen.getByRole('textbox', { name }) as HTMLInputElement;

  it('built in: the package\'s model, a pick of its references in her language saved with the tuning, then 高级参数', async () => {
    const iface = await openCfg('gsv_cpp', 'voice-builtin');
    expect(iface.textContent).toContain('GPT-SoVITS 接口 │ 应用内置');
    await waitFor(() => expect(lamp(iface)).toBe('可用'));
    expect(rowIds()).toEqual(['voice_interface', 'voice_model', 'voice_reference', 'voice_loudness']);
    expect(screen.getByRole('group', { name: '声音模型' }).querySelector('[data-stub="SRow"] > :nth-child(2)')?.textContent).toBe('角色包自带 │ 快速 turbo │ 中文');
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '参考音频' })));
    const options = within(screen.getByRole('listbox', { name: '参考音频' })).getAllByRole('option');
    expect(options.map((o) => [o.textContent, o.getAttribute('aria-selected')])).toEqual([
      ['平静地说完这一句，语气放 │ 5.9 s', 'true'], ['今天天气真好，我们出去走 │ 4.2 s', 'false'], ['夜深了，声音放轻一些，慢 │ 6.4 s', 'false'],
    ]);
    await act(async () => void fireEvent.click(options[1]!));
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await waitFor(() => expect(screen.queryByRole('group', { name: '声线改动' })).toBeNull());
    expect(sent('PUT', '/characters/si/voice')).toEqual([{ tuning: { ...UNSET_TUNING, reference_id: 'reference-2' } }]);
    expect(screen.getByRole('button', { name: /^高级参数/ })).toBeTruthy();
    await act(async () => void fireEvent.click(within(iface).getByRole('button', { name: '功能 › 语音' })));
    expect(window.location.hash).toContain('#/features?item=svc_tts');
  });

  it('built in: a reference saved under another interface reads as the one speech uses, and 播放参考音频 plays that', async () => {
    const references = [{ id: 'clip-a', text: '甲甲甲', duration_s: 1 }, { id: 'clip-b', text: '乙乙乙', duration_s: 2 }];
    const elsewhere: MockRoute = {
      method: 'GET',
      path: '/characters/:character_id/voice',
      handler: () => ({
        status: 200,
        body: { tuning: { ...UNSET_TUNING, reference_id: 'ref-2' }, language: 'zh', service: { profiles: [{ ...PROFILE, default_reference_id: 'clip-b', references }], reason: null }, gsv_api: null, openai_speech: null },
      }),
    };
    await open({ voiceTab: 'cfg' }, [elsewhere], undefined, 'gsv_cpp');
    await screen.findByRole('group', { name: '接口' });
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '参考音频' })));
    expect(within(screen.getByRole('listbox', { name: '参考音频' })).getAllByRole('option').map((o) => o.getAttribute('aria-selected'))).toEqual(['false', 'true']);
    await act(async () => void fireEvent.keyDown(screen.getByRole('listbox', { name: '参考音频' }), { key: 'Escape' }));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '播放参考音频' })));
    const asked = vi.mocked(window.agenticComplex!.agentd.request).mock.calls.map(([, p]) => String(p)).filter((p) => p.startsWith('/voice/reference'));
    expect(asked.map((p) => new URLSearchParams(p.split('?')[1]).get('id'))).toEqual(['clip-b']);
  });

  it('GPT-SoVITS 接口: her weights, reference and its language as text, saved with the tuning', async () => {
    const iface = await openCfg('gsv_api', 'voice-api');
    await waitFor(() => expect(lamp(iface)).toBe('可用'));
    expect(rowIds()).toEqual(['voice_interface', 'voice_gpt_weights', 'voice_sovits_weights', 'voice_ref_audio_path', 'voice_prompt_text', 'voice_prompt_lang', 'voice_loudness']);
    expect(box('GPT 权重').value).toBe('GPT_weights_v2/si-e15.ckpt');
    expect(box('SoVITS 权重').placeholder).toBe('填写服务器模型路径，或本地引擎的声线名称');
    expect(box('参考音频').placeholder).toBe('填写服务器上的 WAV 音频路径');
    expect(within(screen.getByRole('radiogroup', { name: '参考音语言' })).getAllByRole('radio').map((r) => r.textContent)).toEqual(['中文', '日文']);
    expect(screen.getByRole('button', { name: /^高级参数/ })).toBeTruthy();
    await act(async () => void fireEvent.change(box('GPT 权重'), { target: { value: 'GPT_weights_v2/si-e20.ckpt' } }));
    await act(async () => void fireEvent.click(screen.getByRole('radio', { name: '日文' })));
    expect(screen.getByRole('group', { name: '声线改动' }).textContent).toContain('2');
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await waitFor(() => expect(screen.queryByRole('group', { name: '声线改动' })).toBeNull());
    expect(sent('PUT', '/characters/si/voice')).toEqual([{
      tuning: { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null },
      gsv_api: { gpt_weights: 'GPT_weights_v2/si-e20.ckpt', sovits_weights: 'SoVITS_weights_v2/si_e8_s400.pth', ref_audio_path: '/data/ref/si_calm.wav', prompt_text: '平静地说完这一句，语气放松一点就好。', prompt_lang: 'ja' },
    }]);
  });

  it('Breeze 服务: the same Breeze part as built in, her reference clips and her Breeze parameters', async () => {
    const parts: Record<string, unknown> = {};
    for (const [provider, name] of [['breeze_cpp', 'Breeze │ 应用内置'], ['breeze_api', 'Breeze 服务']] as const) {
      const iface = await openCfg(provider, 'voice-breeze');
      expect(iface.textContent, provider).toContain(name);
      const part = await waitFor(() => {
        const el = document.querySelector('[data-voice-engine] [data-breeze-voice]');
        expect(el, provider).not.toBeNull();
        return el as HTMLElement;
      });
      await within(part).findByRole('slider', { name: '情绪强度' });
      await waitFor(() => expect(part.querySelectorAll('[data-clip]').length, provider).toBeGreaterThan(0));
      await waitFor(() => expect(lamp(iface), provider).toBe('可用'));
      parts[provider] = { clips: [...part.querySelectorAll('[data-clip]')].map((c) => c.getAttribute('data-clip')), rows: [...part.querySelectorAll('[role="group"][id^="set-"]')].map((r) => r.id) };
      cleanup();
    }
    expect(parts.breeze_api).toEqual(parts.breeze_cpp);
  });

  it('OpenAI 兼容接口 that lists no voices: 音色 is typed in, and 应用 saves it', async () => {
    const unlisted: MockRoute = {
      method: 'GET',
      path: '/characters/:character_id/voice',
      handler: () => ({ status: 200, body: { tuning: UNSET_TUNING, language: 'zh', service: { profiles: [], reason: null }, gsv_api: null, openai_speech: { model: 'tts-1', voice: '' }, openai_voices: [] } }),
    };
    await open({ voiceTab: 'cfg' }, [unlisted], undefined, 'openai_speech');
    await screen.findByRole('group', { name: '接口' });
    expect(screen.queryByRole('button', { name: '音色' })).toBeNull();
    // Most online services list no voices: the boxes name the usual values.
    expect([box('模型').placeholder, box('音色').placeholder]).toEqual(['服务的模型名，例如 tts-1、gpt-4o-mini-tts', '服务支持的音色名，例如 alloy、nova']);
    await act(async () => void fireEvent.change(box('音色'), { target: { value: 'alloy' } }));
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await waitFor(() => expect(sent('PUT', '/characters/si/voice')).toEqual([{ tuning: UNSET_TUNING, openai_speech: { model: 'tts-1', voice: 'alloy' } }]));
  });

  it('OpenAI 兼容接口: 模型 is required once anything is filled in, and 应用 waits for it', async () => {
    const iface = await openCfg('openai_speech', 'voice-openai');
    await waitFor(() => expect(lamp(iface)).toBe('可用'));
    expect(box('模型').getAttribute('aria-invalid')).not.toBe('true');
    await act(async () => void fireEvent.change(box('模型'), { target: { value: ' ' } }));
    expect(box('模型').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('group', { name: '模型' }).textContent).toContain('请填写模型名称');
    const apply = within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' });
    expect(apply.getAttribute('aria-disabled')).toBe('true');
    await act(async () => void fireEvent.click(apply));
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
    await open({ voiceTab: 'cfg' }, [read, slow], undefined, 'gsv_api');
    await screen.findByRole('group', { name: '接口' });
    await act(async () => void fireEvent.change(box('GPT 权重'), { target: { value: 'GPT_weights_v2/si-e20.ckpt' } }));
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await act(async () => void fireEvent.change(box('SoVITS 权重'), { target: { value: 'SoVITS_weights_v2/si_e9.pth' } }));
    await act(async () => done());
    await waitFor(() => expect(box('GPT 权重').value).toBe('GPT_weights_v2/si-e20.ckpt'));
    expect(box('SoVITS 权重').value).toBe('SoVITS_weights_v2/si_e9.pth');
    expect(screen.getByRole('group', { name: '声线改动' }).textContent).toContain('1');
  });
});
