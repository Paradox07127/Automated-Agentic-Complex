// 声线 › 参数 under Breeze: the current clip's mark, 使用, deleting the user's clip after a confirm, upload refusals, the emotion
// strength slider's save, 恢复默认, the 高级参数 fold, the Japanese unsupported state, and VoicePane mounting it under Breeze only.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireBreezeReference, WireBreezeTuning, WireVoiceTuning } from '../../src/domain/wire';
import { BREEZE_DEFAULTS } from '../../src/mock/breezeVoice';
import type { MockResponse, MockRoute } from '../../src/mock/types';
import { BreezeVoice } from '../../src/pages/character/BreezeVoice';
import { VoicePane } from '../../src/pages/character/VoicePane';

configure({ asyncUtilTimeout: 3000 });

const EMPTY: WireBreezeTuning = { reference_id: null, emotion_strength: null, temperature: null, top_k: null, seed: null, instructions: null };
type Clip = Omit<WireBreezeReference, 'default' | 'current'>;
const PACKAGE: Clip[] = [
  { id: 'reference-1', name: 'reference-1', text: '嗯，可你沉睡的这十年', source: 'package' },
  { id: 'reference-2', name: 'reference-2', text: '今天天气真好', source: 'package' },
];
const MINE: Clip = { id: 'user-0000aaaa', name: 'take', text: '夜深了，慢慢说', source: 'user', duration_s: 7.8 };

let clips: Clip[];
let tuning: WireBreezeTuning;
let calls: Array<[string, string, unknown]>;
/** What POST …/voice/references answers next. */
let addReply: MockResponse | Promise<MockResponse>;
/** The clip reads, held until the test lets each go. */
let held: Array<{ id: string; go: () => void }>;
/** AudioContexts made. */
let made: number;

const noop = () => {};
/** A Web Audio stand-in: a source plays until the test ends it. */
class FakeAudio {
  constructor() {
    made++;
  }
  state = 'running';
  currentTime = 0;
  destination = {};
  createBuffer = (_c: number, n: number, rate: number) => ({ duration: n / rate, getChannelData: () => new Float32Array(n) });
  createBufferSource = () => ({ buffer: null, onended: null, connect: noop, start: noop, stop: noop });
  createGain = () => ({ gain: { value: 1 }, connect: noop });
  resume = async () => {};
  close = async () => {};
}

function routes(): MockRoute[] {
  const log = (method: string, path: string, body: unknown) => calls.push([method, path, body]);
  return [
    {
      method: 'GET',
      path: '/voice/reference',
      handler: ({ query }) => new Promise<MockResponse>((r) => held.push({ id: query.get('id') ?? '', go: () => r({ status: 200, body: { sample_rate: 24000, pcm_base64: 'AAAAAA==' } }) })),
    },
    {
      method: 'POST',
      path: '/voice/preview',
      handler: ({ path, body }) => (
        log('POST', path, body),
        { status: 200, body: { ok: true, reason: null, first_audio_ms: 300, total_ms: 200, audio_ms: 1000, rtf: 0.2, sample_rate: 24000, pcm_base64: 'AAAAAA==' } }
      ),
    },
    {
      method: 'GET',
      path: '/characters/:character_id/voice/references',
      handler: ({ path }) => {
        log('GET', path, null);
        const current = clips.find((c) => c.id === tuning.reference_id) ?? clips[0];
        return { status: 200, body: { references: clips.map((c) => ({ ...c, default: c === clips[0], current: c === current })) } };
      },
    },
    {
      method: 'POST',
      path: '/characters/:character_id/voice/references',
      handler: ({ path, body }) => (log('POST', path, body), addReply),
    },
    {
      method: 'DELETE',
      path: '/characters/:character_id/voice/references/:clip_id',
      handler: ({ path, params }) => {
        log('DELETE', path, null);
        clips = clips.filter((c) => c.id !== params.clip_id);
        if (tuning.reference_id === params.clip_id) tuning = { ...tuning, reference_id: null };
        return { status: 200, body: { tuning } };
      },
    },
    { method: 'GET', path: '/characters/:character_id/voice/breeze', handler: ({ path }) => (log('GET', path, null), { status: 200, body: { tuning, defaults: BREEZE_DEFAULTS } }) },
    {
      method: 'PUT',
      path: '/characters/:character_id/voice/breeze',
      handler: ({ path, body }) => {
        log('PUT', path, body);
        tuning = (body as { tuning: WireBreezeTuning }).tuning;
        return { status: 200, body: { tuning } };
      },
    },
  ];
}

function draw(language: string | null = 'zh') {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: routes() });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <BreezeVoice characterId="si" language={language} />
    </QueryClientProvider>,
  );
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const row = async (id: string) => (await screen.findByText((_, el) => el?.getAttribute('data-clip') === id)) as HTMLElement;
const puts = () => calls.filter(([m]) => m === 'PUT').map(([, , b]) => (b as { tuning: WireBreezeTuning }).tuning);

beforeEach(() => {
  clips = [...PACKAGE];
  tuning = EMPTY;
  calls = [];
  addReply = { status: 201, body: {} };
  held = [];
  made = 0;
  vi.stubGlobal('AudioContext', FakeAudio);
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('BreezeVoice playing a clip', () => {
  const playBtn = async (id: string) => within(await row(id)).getByRole('button', { name: /播放|停止/ });

  it('plays nothing when the clip answers after the pane closed', async () => {
    draw();
    await click(await playBtn('reference-1'));
    await waitFor(() => expect(held).toHaveLength(1));
    cleanup();
    await act(async () => {
      held[0]!.go();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(made).toBe(0);
  });

  it('plays the clip asked for last when an earlier one answers after it', async () => {
    draw();
    await click(await playBtn('reference-1'));
    await click(await playBtn('reference-2'));
    await waitFor(() => expect(held.map((h) => h.id)).toEqual(['reference-1', 'reference-2']));
    await act(async () => held[1]!.go());
    await waitFor(async () => expect((await playBtn('reference-2')).getAttribute('aria-label')).toBe('停止'));
    await act(async () => {
      held[0]!.go();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect((await playBtn('reference-2')).getAttribute('aria-label')).toBe('停止');
    expect((await playBtn('reference-1')).getAttribute('aria-label')).toBe('播放');
  });
});

describe('BreezeVoice upload draft', () => {
  const file = { handle: 'h1', displayName: 'take.wav' };
  const pickBtn = () => screen.findByRole('button', { name: /选择文件/ });
  const wordsBox = () => screen.findByRole('textbox', { name: '参考音频台词' }) as Promise<HTMLInputElement>;
  const addBtn = () => screen.getByRole('button', { name: /添加/ });
  const cancelBtn = () => within(document.querySelector('[data-upload]') as HTMLElement).getByRole('button', { name: '取消' });

  it('opens the next file with no words after 取消', async () => {
    draw();
    vi.spyOn(window.agenticComplex!.files, 'pickFile').mockResolvedValue(file);
    await click(await pickBtn());
    fireEvent.change(await wordsBox(), { target: { value: '夜深了' } });
    await click(cancelBtn());
    await click(await pickBtn());
    expect((await wordsBox()).value).toBe('');
  });

  it('holds the picker, the words and 取消 while the clip uploads', async () => {
    draw();
    vi.spyOn(window.agenticComplex!.files, 'pickFile').mockResolvedValue(file);
    addReply = new Promise<MockResponse>(() => {});
    await click(await pickBtn());
    fireEvent.change(await wordsBox(), { target: { value: '夜深了' } });
    await click(addBtn());
    await waitFor(() => expect(calls.some(([m]) => m === 'POST')).toBe(true));
    expect((await pickBtn()).getAttribute('aria-disabled')).toBe('true');
    expect(cancelBtn().getAttribute('aria-disabled')).toBe('true');
    expect((await wordsBox()).disabled).toBe(true);
  });

  it('keeps a long transcript whole', async () => {
    draw();
    vi.spyOn(window.agenticComplex!.files, 'pickFile').mockResolvedValue(file);
    await click(await pickBtn());
    const box = await wordsBox();
    const text = 'a'.repeat(600);
    // A browser cuts a paste at the field's maxLength.
    fireEvent.change(box, { target: { value: box.maxLength >= 0 ? text.slice(0, box.maxLength) : text } });
    await click(addBtn());
    await waitFor(() => expect(calls.filter(([m]) => m === 'POST').map(([, , b]) => (b as { text: string }).text)).toEqual([text]));
  });

  it('says why 添加 waits while the words are blank', async () => {
    draw();
    vi.spyOn(window.agenticComplex!.files, 'pickFile').mockResolvedValue(file);
    await click(await pickBtn());
    await wordsBox();
    expect(addBtn().getAttribute('aria-disabled')).toBe('true');
    expect(addBtn().getAttribute('title')).toBe('请先填写参考音频台词');
    fireEvent.change(await wordsBox(), { target: { value: '   ' } });
    await click(addBtn());
    expect(addBtn().getAttribute('title')).toBe('请先填写参考音频台词');
    expect(calls.some(([m]) => m === 'POST')).toBe(false);
  });
});

describe('BreezeVoice clips', () => {
  it('marks the package default as current, and the chosen clip once there is one', async () => {
    draw();
    expect(within(await row('reference-1')).getByText('当前')).toBeTruthy();
    expect(within(await row('reference-2')).queryByText('当前')).toBeNull();
    cleanup();
    clips = [...PACKAGE, MINE];
    tuning = { ...EMPTY, reference_id: MINE.id };
    draw();
    expect(within(await row(MINE.id)).getByText('当前')).toBeTruthy();
    expect(within(await row('reference-1')).queryByText('当前')).toBeNull();
  });

  it('使用 saves the clip as the one used and marks it current', async () => {
    draw();
    await click(within(await row('reference-2')).getByRole('button', { name: '使用' }));
    await waitFor(() => expect(puts()).toEqual([{ ...EMPTY, reference_id: 'reference-2' }]));
    await waitFor(() => expect(within(screen.getByText((_, el) => el?.getAttribute('data-clip') === 'reference-2')).getByText('当前')).toBeTruthy());
  });

  it('deletes the user clip only after the confirm', async () => {
    clips = [...PACKAGE, MINE];
    draw();
    expect(within(await row('reference-1')).queryByRole('button', { name: '删除' })).toBeNull();
    await click(within(await row(MINE.id)).getByRole('button', { name: '删除' }));
    const dialog = await screen.findByRole('dialog');
    expect(calls.some(([m]) => m === 'DELETE')).toBe(false);
    await click(within(dialog).getByRole('button', { name: '取消' }));
    expect(calls.some(([m]) => m === 'DELETE')).toBe(false);
    await click(within(await row(MINE.id)).getByRole('button', { name: '删除' }));
    await click(within(await screen.findByRole('dialog')).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(calls.filter(([m]) => m === 'DELETE').map(([, p]) => p)).toEqual([`/characters/si/voice/references/${MINE.id}`]));
    await waitFor(() => expect(screen.queryByText((_, el) => el?.getAttribute('data-clip') === MINE.id)).toBeNull());
  });

  it.each([
    ['too_short', '音频时长不足，至少需要 2 秒。'],
    ['too_long', '音频时长过长，最多支持 30 秒。'],
    ['no_text', '尚未填写参考音频台词。'],
    ['unsupported_format', '仅支持 WAV 格式的音频文件。'],
  ])('says the upload refusal %s as a sentence', async (error, sentence) => {
    draw();
    const file = { handle: 'h1', displayName: 'take.wav' };
    const pick = vi.spyOn(window.agenticComplex!.files, 'pickFile').mockResolvedValue(file);
    addReply = { status: 400, body: { error } };
    await click(await screen.findByRole('button', { name: /选择文件/ }));
    expect(pick).toHaveBeenCalledWith({ purpose: 'voice_reference' });
    fireEvent.change(await screen.findByRole('textbox', { name: '参考音频台词' }), { target: { value: '夜深了' } });
    await click(screen.getByRole('button', { name: /添加/ }));
    expect(await screen.findByText(sentence)).toBeTruthy();
    expect(calls.filter(([m]) => m === 'POST').map(([, , b]) => b)).toEqual([{ path: file, text: '夜深了', language: 'zh' }]);
  });
});

describe('BreezeVoice parameters', () => {
  it('saves the emotion strength the slider rests on', async () => {
    draw();
    const slider = await screen.findByRole('slider', { name: '情绪强度' });
    expect(slider.getAttribute('aria-valuenow')).toBe('1.5');
    fireEvent.change(slider, { target: { value: '2.5' } });
    await waitFor(() => expect(puts()).toEqual([{ ...EMPTY, emotion_strength: 2.5 }]));
  });

  it('the one 恢复默认 of 高级参数 sends null for all its parameters in one save, the emotion strength kept', async () => {
    tuning = { ...EMPTY, emotion_strength: 2.2, temperature: 0.8, top_k: 20, seed: 7, instructions: { zh: { happy: '笑着说' } } };
    draw();
    await screen.findByRole('slider', { name: '情绪强度' });
    expect(screen.getAllByRole('button', { name: '恢复默认' })).toHaveLength(1);
    await click(screen.getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(puts()).toEqual([{ ...EMPTY, emotion_strength: 2.2 }]));
  });

  it('keeps the expert parameters folded until 高级参数 opens', async () => {
    draw();
    await screen.findByRole('slider', { name: '情绪强度' });
    expect(screen.queryByText('随机种子')).toBeNull();
    expect(screen.queryByRole('textbox', { name: '情绪指令 开心' })).toBeNull();
    await click(screen.getByRole('button', { name: /高级参数/ }));
    expect(screen.getByText('随机种子')).toBeTruthy();
    expect(screen.getByText('随机性')).toBeTruthy();
    expect(screen.getByText('候选数')).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: '情绪指令' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: '情绪指令 开心' })).toBeNull();
    await click(screen.getByRole('button', { name: /^情绪指令/ }));
    const happy = screen.getByRole('textbox', { name: '情绪指令 开心' });
    expect(happy.getAttribute('placeholder')).toBe('用开心、轻快的语气说');
  });

  it('has no instruction for 平静, which is spoken as a plain clone', async () => {
    draw();
    await click(await screen.findByRole('button', { name: /高级参数/ }));
    await click(screen.getByRole('button', { name: /^情绪指令/ }));
    expect(screen.getAllByRole('textbox', { name: /^情绪指令 / })).toHaveLength(14);
    expect(screen.queryByRole('textbox', { name: '情绪指令 平静' })).toBeNull();
  });
});

describe('BreezeVoice in Japanese', () => {
  it('shows the unsupported state and where to change the engine, with no clips read', async () => {
    draw('ja');
    expect(await screen.findByText('Breeze 暂不支持当前语言，可在「功能 › 语音」切换为 GPT-SoVITS')).toBeTruthy();
    expect(screen.getByRole('button', { name: /功能 › 语音/ })).toBeTruthy();
    expect(screen.queryByText('角色包自带')).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('BreezeVoice without a voice', () => {
  it('says she has no voice, with no clips read', async () => {
    draw(null);
    expect(await screen.findByText('当前角色未配置声线')).toBeTruthy();
    expect(screen.queryByText(/还不会说/)).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('VoicePane mounting BreezeVoice', () => {
  const UNSET: WireVoiceTuning = { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null };
  const open = (provider: string, language: string | null = 'zh') => {
    const voice: MockRoute = {
      method: 'GET',
      path: '/characters/:character_id/voice',
      handler: () => ({ status: 200, body: { tuning: UNSET, language, service: { profiles: [], reason: null }, gsv_api: null, openai_speech: null } }),
    };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [...routes(), voice] });
    const settings = window.agenticComplex.settings;
    const read = settings.read.bind(settings);
    vi.spyOn(settings, 'read').mockImplementation(async () => {
      const r = await read();
      return { ...r, saved: { ...r.saved, voiceProvider: provider } };
    });
    window.location.hash = '#/character?tab=cfg';
    return render(
      <QueryClientProvider client={createQueryClient()}>
        <VoicePane character="si" toast={() => {}} />
      </QueryClientProvider>,
    );
  };

  it('shows the Breeze part under Breeze', async () => {
    const { container } = open('breeze_cpp');
    await waitFor(() => expect(container.querySelector('[data-breeze-voice]')).not.toBeNull());
  });

  it('says a Breeze row\'s sentence on the pane\'s one foot line', async () => {
    const { container } = open('breeze_cpp');
    await waitFor(() => expect(container.querySelector('#set-breeze_strength')).not.toBeNull());
    const feet = container.querySelectorAll('[data-stub="SRowFoot"]');
    expect(feet).toHaveLength(1);
    expect(feet[0]!.closest('[data-breeze-voice]')).toBeNull();
    fireEvent.mouseEnter(container.querySelector('#set-breeze_strength')!);
    expect(feet[0]!.textContent).toBe('情绪强度数值越高，语调中的情绪表现越强烈');
  });

  it('says only the short status on the interface row for a language Breeze does not speak', async () => {
    const { container } = open('breeze_cpp', 'ja');
    await waitFor(() => expect(container.querySelector('[data-breeze-voice]')).not.toBeNull());
    const row = container.querySelector('#set-voice_interface') as HTMLElement;
    expect(within(row).getByText('不支持此语言')).toBeTruthy();
    expect(within(row).queryByText(/还不会说/)).toBeNull();
  });

  it('says she cannot speak on the interface row while she has no reference clip', async () => {
    clips = [];
    const { container } = open('breeze_cpp');
    await waitFor(() => expect(container.querySelector('[data-breeze-voice]')).not.toBeNull());
    const row = container.querySelector('#set-voice_interface') as HTMLElement;
    await waitFor(() => expect(within(row).getByText('不支持：当前角色缺少参考音频，请在角色页「语音 › 声线」中上传')).toBeTruthy());
  });

  it('says she has no voice on the interface row and in the Breeze part when she has none', async () => {
    const { container } = open('breeze_cpp', null);
    await waitFor(() => expect(container.querySelector('[data-breeze-voice]')).not.toBeNull());
    const row = container.querySelector('#set-voice_interface') as HTMLElement;
    expect(within(row).getByText('不支持：当前角色未配置声线')).toBeTruthy();
    expect(within(container.querySelector('[data-breeze-voice]') as HTMLElement).getByText('当前角色未配置声线')).toBeTruthy();
  });

  it('synthesizes a line again once her Breeze parameters changed', async () => {
    open('breeze_cpp');
    const previews = () => calls.filter(([, p]) => p === '/voice/preview').length;
    const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });
    const line = () => within(screen.getByRole('list', { name: '语音记录' })).getByRole('button', { name: /早安/ });
    await screen.findByRole('slider', { name: '情绪强度' });
    await click(tab('语音记录'));
    await click(line());
    await waitFor(() => expect(line().closest('[data-line]')!.hasAttribute('data-playing')).toBe(true));
    expect(previews()).toBe(1);
    await click(line());
    await click(tab('声线'));
    fireEvent.change(await screen.findByRole('slider', { name: '情绪强度' }), { target: { value: '2.5' } });
    await waitFor(() => expect(puts()).toEqual([{ ...EMPTY, emotion_strength: 2.5 }]));
    await click(tab('语音记录'));
    await click(line());
    await waitFor(() => expect(previews()).toBe(2));
  });

  it('leaves it out under GPT-SoVITS', async () => {
    const { container } = open('gsv_cpp');
    await waitFor(() => expect(container.querySelector('[data-voice-cfg]')).not.toBeNull());
    expect(container.querySelector('[data-breeze-voice]')).toBeNull();
  });
});
