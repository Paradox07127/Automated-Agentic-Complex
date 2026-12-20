// 角色页「声线」: the rail item, its two tabs, a line synthesized with the draft tuning, a profile switch, 应用's PUT, the blocked pane
// and the voice pack import.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireVoiceProfile, WireVoiceTuning } from '../../src/domain/wire';
import { MOTIONS } from '../../src/mock/character';
import type { MockRoute } from '../../src/mock/types';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';
import { setDevMode } from '../../src/shell/devMode';
import { setPlugins } from '../../src/shell/plugins';

const noop = () => {};

const props: OperatorProps = {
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

type Node = { gain?: { value: number }; to: unknown[]; connect: (to: unknown) => void };
const node = (more: object = {}): Node => {
  const n: Node = { ...more, to: [], connect: (to) => void n.to.push(to) };
  return n;
};
/** What each source played through: the gain node it was connected to, and where that went. */
let played: Array<{ source: Node; destination: unknown }> = [];

/** A Web Audio stand-in: a source plays until the test ends it. */
class FakeAudio {
  state = 'running';
  currentTime = 0;
  destination = {};
  createBuffer = (_c: number, n: number, rate: number) => ({ duration: n / rate, getChannelData: () => new Float32Array(n) });
  createBufferSource = () => {
    const source = node({ buffer: null, onended: null, stop: noop });
    return Object.assign(source, { start: () => void played.push({ source, destination: this.destination }) });
  };
  createGain = () => node({ gain: { value: 1 } });
  resume = async () => {};
  close = async () => {};
}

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

const UNSET_TUNING: WireVoiceTuning = { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null };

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
  played = [];
  vi.stubGlobal('AudioContext', FakeAudio);
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('语音 on the rail', () => {
  it('sits after 动作, before 设定 and the 舞蹈 cell, and is the current item on the voice pane', async () => {
    await open();
    const rail = screen.getByRole('navigation', { name: '角色分区' });
    const cells = within(rail).getAllByRole('button');
    expect(cells.map((b) => b.textContent?.match(/总览|外观|动作|语音|设定|舞蹈|MMD/)?.[0])).toEqual(['总览', '外观', '动作', '语音', '设定', '舞蹈']);
    expect(cells[3]?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-view="operator"]')?.getAttribute('data-panel')).toBe('wide');
  });
});

describe('声线 tabs', () => {
  it('opens on 语音记录 with the fixed lines, and 参数 has the settings rows', async () => {
    await open();
    await screen.findByRole('list', { name: '语音记录' });
    expect(tab('语音记录').getAttribute('aria-selected')).toBe('true');
    expect(screen.getAllByRole('tab').map((x) => x.textContent)).toEqual(['语音记录', '声线']);
    expect(line('早安').textContent).toContain('早上好。今天的日程我已经过一遍了。');
    expect(line('需要批准')).toBeTruthy();
    await toCfg();
    expect(tab('声线').getAttribute('aria-selected')).toBe('true');
    // 声音 and 风格 each share one dark plate on either theme, split by rules, not a plate each.
    for (const names of [['接口', '声线包', '参考音频'], ['档位', '尾音处理', '响度补偿']]) {
      const rows = names.map((name) => screen.getByRole('group', { name }));
      const plate = rows[0]!.parentElement!;
      expect(rows.every((r) => r.parentElement === plate && !r.hasAttribute('data-theme'))).toBe(true);
      expect(plate.getAttribute('data-theme')).toBe('dark');
    }
    // A row's sentence is in the foot bar, not under its title.
    fireEvent.mouseEnter(screen.getByRole('group', { name: '档位' }));
    expect(screen.getByRole('group', { name: '声线说明' }).textContent).toContain('细腻模式更贴近角色原声');
    expect(screen.queryByRole('list', { name: '语音记录' })).toBeNull();
    const seg = screen.getByRole('radiogroup', { name: '档位' });
    expect(within(seg).getAllByRole('radio').map((r) => r.textContent)).toEqual(['快速 turbo', '细腻 dev']);
    expect(within(screen.getByRole('radiogroup', { name: '尾音处理' })).getByRole('radio', { name: '开' }).getAttribute('aria-checked')).toBe('true');
    // 高级参数 opens on demand.
    expect(screen.queryByRole('slider', { name: '随机性' })).toBeNull();
    await act(async () => void fireEvent.click(tab('语音记录')));
    expect(screen.getByRole('list', { name: '语音记录' })).toBeTruthy();
  });
});

describe('试听', () => {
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

  it('still marks a played line 已缓存 and plays it without a request when the pane is opened again', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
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

  it('`board=1`: the lines the mockup marks 已缓存 open cached', async () => {
    window.location.hash = '#/character?pane=voice&board=1';
    onTestFinished(() => void (window.location.hash = ''));
    await open();
    await screen.findByRole('list', { name: '语音记录' });
    await waitFor(() => expect(screen.getAllByText('已缓存')).toHaveLength(4));
    expect(['早安', '被点击', '久坐提醒', '任务完成'].every((l) => within(line(l)).queryByText('已缓存'))).toBe(true);
  });

  it('`board=1`: 被点击 opens as the line last pressed, the mockup\'s yellow-framed row, and nothing plays', async () => {
    window.location.hash = '#/character?pane=voice&board=1';
    onTestFinished(() => void (window.location.hash = ''));
    await open();
    await screen.findByRole('list', { name: '语音记录' });
    expect(line('被点击').getAttribute('aria-pressed')).toBe('true');
    expect(line('早安').getAttribute('aria-pressed')).toBe('false');
    expect(playing('被点击')).toBe(false);
  });

  it('opens with no line picked outside the board demo', async () => {
    await open();
    await screen.findByRole('list', { name: '语音记录' });
    expect(within(screen.getByRole('list', { name: '语音记录' })).queryAllByRole('button', { pressed: true })).toHaveLength(0);
  });

  it('reports a failed synthesis with the voice test wording', async () => {
    const toast = vi.fn();
    const fail: MockRoute = { method: 'POST', path: '/voice/preview', handler: () => ({ status: 200, body: { ok: false, reason: 'timeout', first_audio_ms: null, total_ms: null, audio_ms: null, rtf: null, sample_rate: null, pcm_base64: null } }) };
    await open({ toast }, [fail]);
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('试听失败：请求超时', { severity: 'danger' }));
    expect(playing('早安')).toBe(false);
  });

  it('keeps the yellow frame on the line last played after its clip ends', async () => {
    await open();
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('被点击')));
    await waitFor(() => expect(playing('被点击')).toBe(true));
    await act(async () => void (played.at(-1)!.source as unknown as { onended: () => void }).onended());
    expect(playing('被点击')).toBe(false);
    expect(line('被点击').getAttribute('aria-pressed')).toBe('true');
    expect(line('被点击').closest('[data-stub="DarkRow"]')!.hasAttribute('data-selected')).toBe(true);
  });

  it('puts the cursor in the box when 试听 is pressed with nothing typed, and asks for nothing', async () => {
    await open();
    await screen.findByRole('list', { name: '语音记录' });
    const button = screen.getByRole('button', { name: '试听' });
    expect(button.getAttribute('aria-disabled')).toBeNull();
    await act(async () => void fireEvent.click(button));
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '试听台词' }));
    expect(sent('POST', '/voice/preview')).toEqual([]);
  });

  it('shows the last synthesis\' timing in developer mode only', async () => {
    setDevMode(false);
    onTestFinished(() => localStorage.removeItem('ef.devMode'));
    await open();
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(playing('早安')).toBe(true));
    expect(screen.queryByRole('status')).toBeNull();
    await act(async () => setDevMode(true));
    expect(screen.getByRole('status').textContent).toContain('首音 0.31 s');
    expect(screen.getByRole('status').textContent).toContain('RTF 0.21');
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

  it('恢复默认 sets the advanced parameters back and leaves profile and postprocess, and 撤销 drops the draft', async () => {
    const saved: MockRoute = {
      method: 'GET',
      path: '/characters/:character_id/voice',
      handler: () => ({
        status: 200,
        body: { tuning: { profile: 'dev', postprocess: 'none', reference_id: null, temperature: 0.9, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null }, language: 'ja', service: { profiles: [PROFILE], reason: null } },
      }),
    };
    await open({}, [saved]);
    // A Japanese voice reads the Japanese lines.
    await screen.findByRole('list', { name: '语音记录' });
    expect(line('早安').textContent).toContain('おはよう');
    await toCfg();
    // 恢复默认 sits under the rows of 高级参数.
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /^高级参数/ })));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '恢复默认' })));
    // Only temperature was set among the advanced parameters.
    expect(screen.getByRole('group', { name: '声线改动' }).textContent).toContain('1');
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '撤销' })));
    expect(screen.queryByRole('group', { name: '声线改动' })).toBeNull();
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
    const [amp] = source.to as [Node];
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
  it('a failed read says why in words, not the code', async () => {
    const down: MockRoute = { method: 'GET', path: '/characters/:character_id/voice', handler: () => ({ status: 503, body: { error: 'no_bindings' } }) };
    await open({}, [down]);
    const bar = await screen.findByText(/读取声线失败：/);
    expect(bar.textContent).not.toContain('no_bindings');
  });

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
});

describe('声线 without a service', () => {
  it('blocks the pane with 前往配置 when the TTS does not answer', async () => {
    window.location.hash = '#/character?demo=voice-down';
    try {
      await open();
      await screen.findByRole('list', { name: '语音记录' });
      expect(screen.getByRole('button', { name: '前往配置' })).toBeTruthy();
      expect(document.body.textContent).toContain('无法连接');
    } finally {
      window.location.hash = '';
    }
  });

  it('covers the pane with 已关闭 语音 and its switch when the voice plug-in is off, the body greyed and inert', async () => {
    setPlugins({ 'plugins.voice': false });
    onTestFinished(() => setPlugins({}));
    await open();
    const board = await screen.findByRole('status', { name: '语音' });
    expect(within(board).getByText('已关闭')).toBeTruthy();
    expect(within(board).getByRole('button', { name: '前往开启' })).toBeTruthy();
    expect(document.querySelector('[data-pane="voice"] [inert]')).not.toBeNull();
    expect(document.body.textContent).not.toContain('可发声');
    // The fixed lines stay in view as rows that play nothing.
    const lines = screen.getByRole('list', { name: '语音记录' });
    expect(within(lines).getAllByRole('listitem')).toHaveLength(7);
    expect(within(lines).queryAllByRole('button')).toHaveLength(0);
  });

  it('reads nothing of her voice from agentd while the voice plug-in is off', async () => {
    setPlugins({ 'plugins.voice': false });
    onTestFinished(() => setPlugins({}));
    await open();
    await screen.findByRole('status', { name: '语音' });
    await act(async () => {});
    expect(sent('GET', '/characters/si/voice')).toEqual([]);
  });

  it('says she has no voice, with no button', async () => {
    await open({ current: 'voice_a' });
    expect(await screen.findByText('当前角色没有声线')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '前往配置' })).toBeNull();
    expect(screen.queryByRole('list', { name: '语音记录' })).toBeNull();
  });
});

describe('声线包', () => {
  const packRow = () => screen.getByRole('group', { name: '声线包' });
  const voiceOf = (profiles: WireVoiceProfile[]): MockRoute => ({
    method: 'GET',
    path: '/characters/:character_id/voice',
    handler: () => ({ status: 200, body: { tuning: { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null }, language: 'zh', service: { profiles, reason: null } } }),
  });

  it('heads 声线 with the pack of the default profile, its version left out when it has none', async () => {
    await open();
    await toCfg();
    await waitFor(() => expect(packRow().textContent).toContain('si │ 20261130.1'));
    expect(within(packRow()).getByRole('button', { name: '导入' })).toBeTruthy();
    cleanup();
    await open({}, [voiceOf([PROFILE])]);
    await toCfg();
    await waitFor(() => expect(packRow().textContent).toContain('si'));
    expect(packRow().textContent).not.toContain('│');
  });

  it('导入 imports a pack for her, then reads her voice again and names the version', async () => {
    const toast = vi.fn();
    await open({ toast });
    await toCfg();
    const importPack = vi.spyOn(window.agenticComplex!.voice, 'importPack');
    const reads = sent('GET', '/characters/si/voice').length;
    await act(async () => void fireEvent.click(within(packRow()).getByRole('button', { name: '导入' })));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已导入声线包 20261130.1'));
    expect(importPack).toHaveBeenCalledWith({ character: 'si' });
    await waitFor(() => expect(sent('GET', '/characters/si/voice').length).toBeGreaterThan(reads));
  });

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

  it('shows the upload while it runs', async () => {
    await open({}, [], (b) => {
      vi.spyOn(b.character, 'importState').mockResolvedValue({ running: true, kind: 'voice', title: 'si-20261130.1', stage: 'upload', fraction: 0.5 });
    });
    await toCfg();
    const bar = await within(packRow()).findByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('50');
    expect(within(packRow()).getByRole('button', { name: '导入' }).getAttribute('aria-busy')).toBe('true');
  });

  it('says why an import failed, and nothing for a cancelled panel', async () => {
    const toast = vi.fn();
    await open({ toast });
    await toCfg();
    const importPack = vi.spyOn(window.agenticComplex!.voice, 'importPack');
    const press = () => act(async () => void fireEvent.click(within(packRow()).getByRole('button', { name: '导入' })));
    for (const [reason, text] of [
      ['invalid_pack', '声线包无效'],
      ['base_mismatch', '口型同步服务缺少此声线所需的基础模型'],
      ['voice_id_mismatch', '声线包与上传目标不符'],
      ['disk_full', '口型同步服务所在磁盘空间不足'],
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
  });

  it('offers 导入声线包 when she has no voice, or the service has none for her', async () => {
    await open({ current: 'voice_a' });
    await screen.findByText('当前角色没有声线');
    const importPack = vi.spyOn(window.agenticComplex!.voice, 'importPack');
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '导入声线包' })));
    expect(importPack).toHaveBeenCalledWith({ character: 'voice_a' });
    // The fake import ends on timers; one still pending when the file ends sets state after jsdom is gone.
    await act(async () => void (await importPack.mock.results[0]!.value));
    cleanup();
    await open({}, [voiceOf([])]);
    await screen.findByText('口型同步服务中未找到此声线');
    expect(screen.getByRole('button', { name: '导入声线包' })).toBeTruthy();
    expect(screen.queryByRole('list', { name: '语音记录' })).toBeNull();
  });
});

describe('声线 tab on each voice interface', () => {
  /** The pane opened by URL on 声线 with `demo`, which picks the fake voice the GET returns. */
  const openCfg = async (provider: string, demo: string) => {
    window.location.hash = `#/character?pane=voice&tab=cfg&demo=${demo}`;
    onTestFinished(() => {
      window.location.hash = '';
    });
    await open({}, [], undefined, provider);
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
    window.location.hash = '#/character?pane=voice&tab=cfg';
    onTestFinished(() => {
      window.location.hash = '';
    });
    await open({}, [elsewhere], undefined, 'gsv_cpp');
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

  it('GPT-SoVITS 接口 with nothing named for her says it cannot read her out', async () => {
    const iface = await openCfg('gsv_api', 'voice-api-empty');
    await waitFor(() => expect(lamp(iface)).toBe('不支持：尚未指定 GPT-SoVITS 接口的声线'));
    expect(box('GPT 权重').value).toBe('');
  });

  it('OpenAI 兼容接口: the model and a voice from the service\'s list, without 高级参数', async () => {
    const iface = await openCfg('openai_speech', 'voice-openai');
    await waitFor(() => expect(lamp(iface)).toBe('可用'));
    expect(iface.textContent).toContain('OpenAI 兼容接口');
    expect(rowIds()).toEqual(['voice_interface', 'voice_openai_model', 'voice_openai_voice', 'voice_loudness']);
    expect(box('模型').value).toBe('kokoro');
    expect(screen.queryByRole('button', { name: /^高级参数/ })).toBeNull();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '音色' })));
    expect(within(screen.getByRole('listbox', { name: '音色' })).getAllByRole('option').map((o) => [o.textContent, o.getAttribute('aria-selected')])).toEqual([
      ['af_heart', 'false'], ['zf_xiaoxiao', 'true'], ['jf_alpha', 'false'],
    ]);
  });

  it('OpenAI 兼容接口 that lists no voices: 音色 is typed in, and 应用 saves it', async () => {
    const unlisted: MockRoute = {
      method: 'GET',
      path: '/characters/:character_id/voice',
      handler: () => ({ status: 200, body: { tuning: UNSET_TUNING, language: 'zh', service: { profiles: [], reason: null }, gsv_api: null, openai_speech: { model: 'tts-1', voice: '' }, openai_voices: [] } }),
    };
    window.location.hash = '#/character?pane=voice&tab=cfg';
    onTestFinished(() => {
      window.location.hash = '';
    });
    await open({}, [unlisted], undefined, 'openai_speech');
    await screen.findByRole('group', { name: '接口' });
    expect(screen.queryByRole('button', { name: '音色' })).toBeNull();
    await act(async () => void fireEvent.change(box('音色'), { target: { value: 'alloy' } }));
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await waitFor(() => expect(sent('PUT', '/characters/si/voice')).toEqual([{ tuning: UNSET_TUNING, openai_speech: { model: 'tts-1', voice: 'alloy' } }]));
  });

  it('OpenAI 兼容接口: 恢复默认 also resets 响度补偿', async () => {
    const louder: MockRoute = {
      method: 'GET',
      path: '/characters/:character_id/voice',
      handler: () => ({ status: 200, body: { tuning: { ...UNSET_TUNING, loudness_db: 6 }, language: 'zh', service: { profiles: [], reason: null }, gsv_api: null, openai_speech: null, openai_voices: [] } }),
    };
    window.location.hash = '#/character?pane=voice&tab=cfg';
    onTestFinished(() => {
      window.location.hash = '';
    });
    await open({}, [louder], undefined, 'openai_speech');
    await screen.findByRole('group', { name: '接口' });
    const reset = screen.getByRole('button', { name: '恢复默认' });
    expect(reset.getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => void fireEvent.click(reset));
    expect((screen.getByRole('slider', { name: '响度补偿' }) as HTMLInputElement).getAttribute('aria-valuetext')).toBe('0.0dB');
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await waitFor(() => expect(sent('PUT', '/characters/si/voice')).toEqual([{ tuning: UNSET_TUNING, openai_speech: null }]));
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

  it('GPT-SoVITS 接口: 采样步数 and 引导强度 read 服务默认 until set, and 应用 sends only what is set', async () => {
    await openCfg('gsv_api', 'voice-api');
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /^高级参数/ })));
    for (const name of ['采样步数', '引导强度']) {
      expect(within(screen.getByRole('radiogroup', { name })).getByRole('radio', { name: '服务默认' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.queryByRole('slider', { name })).toBeNull();
    }
    await act(async () => void fireEvent.click(within(screen.getByRole('radiogroup', { name: '采样步数' })).getByRole('radio', { name: '自定义' })));
    const steps = screen.getByRole('spinbutton', { name: '采样步数（数值）' });
    await act(async () => void fireEvent.change(steps, { target: { value: '8' } }));
    await act(async () => void fireEvent.blur(steps));
    const apply = () => act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await apply();
    await waitFor(() => expect(sent('PUT', '/characters/si/voice')).toHaveLength(1));
    expect((sent('PUT', '/characters/si/voice')[0] as { tuning: WireVoiceTuning }).tuning).toMatchObject({ sample_steps: 8, cfg_rate: null });
    await waitFor(() => expect(screen.queryByRole('group', { name: '声线改动' })).toBeNull());
    await act(async () => void fireEvent.click(within(screen.getByRole('radiogroup', { name: '采样步数' })).getByRole('radio', { name: '服务默认' })));
    await apply();
    await waitFor(() => expect(sent('PUT', '/characters/si/voice')).toHaveLength(2));
    expect((sent('PUT', '/characters/si/voice')[1] as { tuning: WireVoiceTuning }).tuning).toMatchObject({ sample_steps: null, cfg_rate: null });
  });

  it('plays a line again with the voice applied since, not the clip of the one before', async () => {
    window.location.hash = '#/character?pane=voice&demo=voice-openai';
    onTestFinished(() => {
      window.location.hash = '';
    });
    await open({}, [], undefined, 'openai_speech');
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(within(line('早安')).getByText('已缓存')).toBeTruthy());
    await act(async () => void fireEvent.click(tab('声线')));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '音色' })));
    await act(async () => void fireEvent.click(within(screen.getByRole('listbox', { name: '音色' })).getByRole('option', { name: 'af_heart' })));
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await waitFor(() => expect(screen.queryByRole('group', { name: '声线改动' })).toBeNull());
    await act(async () => void fireEvent.click(tab('语音记录')));
    expect(within(line('早安')).queryByText('已缓存')).toBeNull();
    // The first click stops the clip still playing.
    await act(async () => void fireEvent.click(line('早安')));
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(sent('POST', '/voice/preview')).toHaveLength(2));
  });

  it('reads her voice again after 应用, as the service derives her voice from what was saved', async () => {
    await openCfg('gsv_api', 'voice-api');
    const reads = sent('GET', '/characters/si/voice').length;
    await act(async () => void fireEvent.change(box('GPT 权重'), { target: { value: 'GPT_weights_v2/si-e20.ckpt' } }));
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await waitFor(() => expect(sent('GET', '/characters/si/voice').length).toBeGreaterThan(reads));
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
    window.location.hash = '#/character?pane=voice&tab=cfg';
    onTestFinished(() => {
      window.location.hash = '';
    });
    await open({}, [read, slow], undefined, 'gsv_api');
    await screen.findByRole('group', { name: '接口' });
    await act(async () => void fireEvent.change(box('GPT 权重'), { target: { value: 'GPT_weights_v2/si-e20.ckpt' } }));
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await act(async () => void fireEvent.change(box('SoVITS 权重'), { target: { value: 'SoVITS_weights_v2/si_e9.pth' } }));
    await act(async () => done());
    await waitFor(() => expect(box('GPT 权重').value).toBe('GPT_weights_v2/si-e20.ckpt'));
    expect(box('SoVITS 权重').value).toBe('SoVITS_weights_v2/si_e9.pth');
    expect(screen.getByRole('group', { name: '声线改动' }).textContent).toContain('1');
  });

  it('口型同步接口: the voice pack, 档位, 尾音处理 and the reference list as before', async () => {
    const iface = await openCfg('gsv_remote', 'voice-sync');
    expect(iface.textContent).toContain('口型同步接口');
    await waitFor(() => expect(lamp(iface)).toBe('可用'));
    expect(rowIds()).toEqual(['voice_interface', 'voice_pack', 'voice_reference', 'voice_profile', 'voice_postprocess', 'voice_loudness']);
    expect(screen.getByRole('button', { name: '参考音频' })).toBeTruthy();
  });
});
