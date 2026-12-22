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
let held: Array<{ id: string; go: () => void; fail: () => void }>;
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
  suspend = async () => {};
  close = async () => {};
}

function routes(): MockRoute[] {
  const log = (method: string, path: string, body: unknown) => calls.push([method, path, body]);
  return [
    {
      method: 'GET',
      path: '/voice/reference',
      handler: ({ query }) =>
        new Promise<MockResponse>((r) =>
          held.push({
            id: query.get('id') ?? '',
            go: () => r({ status: 200, body: { sample_rate: 24000, pcm_base64: 'AAAAAA==' } }),
            fail: () => r({ status: 404, body: { error: 'no_reference' } }),
          }),
        ),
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

  it('says nothing failed when an earlier clip fails after the one asked for last plays', async () => {
    draw();
    await click(await playBtn('reference-1'));
    await click(await playBtn('reference-2'));
    await waitFor(() => expect(held.map((h) => h.id)).toEqual(['reference-1', 'reference-2']));
    await act(async () => held[1]!.go());
    await waitFor(async () => expect((await playBtn('reference-2')).getAttribute('aria-label')).toBe('停止'));
    await act(async () => {
      held[0]!.fail();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('BreezeVoice upload draft', () => {
  const file = { handle: 'h1', displayName: 'take.wav' };
  const pickBtn = () => screen.findByRole('button', { name: /选择文件/ });
  const wordsBox = () => screen.findByRole('textbox', { name: '参考音频台词' }) as Promise<HTMLInputElement>;
  const addBtn = () => screen.getByRole('button', { name: /添加/ });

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
});

describe('BreezeVoice clips', () => {
  it('使用 saves the clip as the one used and marks it current', async () => {
    draw();
    await click(within(await row('reference-2')).getByRole('button', { name: '使用' }));
    await waitFor(() => expect(puts()).toEqual([{ ...EMPTY, reference_id: 'reference-2' }]));
    await waitFor(() => expect(within(screen.getByText((_, el) => el?.getAttribute('data-clip') === 'reference-2')).getByText('当前')).toBeTruthy());
  });

  it('keeps the clip chosen last as current when an earlier 使用 answers after it', async () => {
    clips = [...PACKAGE, MINE];
    const answers: Array<() => void> = [];
    const r = routes().map((x) =>
      x.method === 'PUT'
        ? { ...x, handler: (req: Parameters<typeof x.handler>[0]) => new Promise<MockResponse>((go) => void Promise.resolve(x.handler(req)).then((res) => answers.push(() => go(res)))) }
        : x,
    );
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: r });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <BreezeVoice characterId="si" language="zh" />
      </QueryClientProvider>,
    );
    await click(within(await row('reference-2')).getByRole('button', { name: '使用' }));
    await click(within(await row(MINE.id)).getByRole('button', { name: '使用' }));
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => answers[1]!());
    await act(async () => {
      answers[0]!();
      await new Promise((go) => setTimeout(go, 50));
    });
    await waitFor(() => expect(within(screen.getByText((_, el) => el?.getAttribute('data-clip') === MINE.id)).getByText('当前')).toBeTruthy());
    expect(within(screen.getByText((_, el) => el?.getAttribute('data-clip') === 'reference-2')).queryByText('当前')).toBeNull();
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
});

describe('BreezeVoice parameters', () => {
  it('the one 恢复默认 of 高级参数 sends null for all its parameters in one save, the emotion strength kept', async () => {
    tuning = { ...EMPTY, emotion_strength: 2.2, temperature: 0.8, top_k: 20, seed: 7, instructions: { zh: { happy: '笑着说' } } };
    draw();
    await screen.findByRole('slider', { name: '情绪强度' });
    expect(screen.getAllByRole('button', { name: '恢复默认' })).toHaveLength(1);
    await click(screen.getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(puts()).toEqual([{ ...EMPTY, emotion_strength: 2.2 }]));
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

describe('VoicePane mounting BreezeVoice', () => {
  const UNSET: WireVoiceTuning = { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null };
  const open = (provider: string, language: string | null = 'zh', client = createQueryClient()) => {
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
    return render(
      <QueryClientProvider client={client}>
        <VoicePane character="si" toast={() => {}} tab="cfg" />
      </QueryClientProvider>,
    );
  };
  const previews = () => calls.filter(([, p]) => p === '/voice/preview').length;
  const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });
  const line = () => within(screen.getByRole('list', { name: '语音记录' })).getByRole('button', { name: /早安/ });
  /** Plays 早安 once, then stops it. */
  const playOnce = async () => {
    await click(tab('语音记录'));
    await click(line());
    await waitFor(() => expect(line().closest('[data-line]')!.hasAttribute('data-playing')).toBe(true));
    await click(line());
  };

  it('synthesizes a line again once another Breeze model is made current in 设置', async () => {
    const client = createQueryClient();
    open('breeze_cpp', 'zh', client);
    await screen.findByRole('slider', { name: '情绪强度' });
    await playOnce();
    expect(previews()).toBe(1);
    // 设置 › 语音's 设为当前 puts the library it answers in this one cache entry.
    const models = await window.agenticComplex!.agentd.request('GET', '/voice/models');
    await act(async () => void client.setQueryData(['voice', 'models'], { ...(models.body as object), current: 'q4_k' }));
    await waitFor(() => expect(within(line()).queryByText('已缓存')).toBeNull());
    await click(line());
    await waitFor(() => expect(previews()).toBe(2));
  });

  it('lists and synthesizes English lines for her English voice', async () => {
    open('breeze_cpp', 'en');
    await screen.findByRole('slider', { name: '情绪强度' });
    await click(tab('语音记录'));
    expect(screen.getByRole('list', { name: '语音记录' }).textContent).not.toContain('早上好');
    await click(line());
    await waitFor(() => expect(previews()).toBe(1));
    const [, , body] = calls.find(([, p]) => p === '/voice/preview')!;
    expect((body as { text: string }).text).toMatch(/^[\x20-\x7e’]+$/);
  });

  it('synthesizes a line again once the reference clip it used is deleted', async () => {
    clips = [MINE, ...PACKAGE];
    open('breeze_cpp');
    await screen.findByRole('slider', { name: '情绪强度' });
    await playOnce();
    expect(previews()).toBe(1);
    await click(tab('声线'));
    await click(within(await row(MINE.id)).getByRole('button', { name: '删除' }));
    await click(within(await screen.findByRole('dialog')).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(screen.queryByText((_, el) => el?.getAttribute('data-clip') === MINE.id)).toBeNull());
    await click(tab('语音记录'));
    await click(line());
    await waitFor(() => expect(previews()).toBe(2));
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
});
