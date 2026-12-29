import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireBreezeReference, WireBreezeTuning, WireVoiceTuning } from '../../src/domain/wire';
import { BREEZE_DEFAULTS } from '../../src/mock/breezeVoice';
import type { MockResponse, MockRoute } from '../../src/mock/types';
import { BreezeVoice } from '../../src/pages/character/BreezeVoice';
import { VoicePane } from '../../src/pages/character/VoicePane';
import { FakeAudio } from './fakeAudio';

const EMPTY: WireBreezeTuning = { reference_id: null, emotion_strength: null, temperature: null, top_k: null, seed: null, emotion_references: null };
type Clip = Omit<WireBreezeReference, 'default' | 'current'>;
const PACKAGE: Clip[] = [
  { id: 'reference-1', name: 'reference-1', text: '嗯，可你沉睡的这十年', source: 'package', emotions: [] },
  { id: 'reference-2', name: 'reference-2', text: '今天天气真好', source: 'package', emotions: ['happy'] },
];
const MINE: Clip = { id: 'user-0000aaaa', name: 'take', text: '夜深了，慢慢说', source: 'user', duration_s: 7.8, emotions: [] };

let clips: Clip[];
let tuning: WireBreezeTuning;
let calls: Array<[string, string, unknown]>;
/** What POST …/voice/references answers next. */
let addReply: MockResponse | Promise<MockResponse>;
/** The clip reads, held until the test lets each go. */
let held: Array<{ id: string; go: () => void; fail: () => void }>;
/** AudioContexts made. */
let made: number;

class CountedAudio extends FakeAudio {
  constructor() {
    super();
    made++;
  }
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
      <BreezeVoice characterId="si" language={language} toast={() => {}} />
    </QueryClientProvider>,
  );
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const row = async (id: string) => (await screen.findByText((_, el) => el?.getAttribute('data-clip') === id)) as HTMLElement;
const usesKey = async (id: string) => within(await row(id)).getByRole('button', { name: /^用在/ });
/** Ticks or unticks a use of clip `id` in its list, and closes the list. */
const tick = async (id: string, use: string) => {
  await click(await usesKey(id));
  await click(screen.getByRole('menuitemcheckbox', { name: use }));
  await click(await usesKey(id));
};
const puts = () => calls.filter(([m]) => m === 'PUT').map(([, , b]) => (b as { tuning: WireBreezeTuning }).tuning);

beforeEach(() => {
  clips = [...PACKAGE];
  tuning = EMPTY;
  calls = [];
  addReply = { status: 201, body: {} };
  held = [];
  made = 0;
  vi.stubGlobal('AudioContext', CountedAudio);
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
  /** Picks a stereo file Chromium decodes to `seconds` at half scale on the left alone; null: one it cannot decode. */
  const pick = async (seconds: number | null) => {
    vi.stubGlobal('OfflineAudioContext', class {
      rate: number;
      constructor(_channels: number, _length: number, rate: number) {
        this.rate = rate;
      }
      decodeAudioData = async () => {
        if (seconds === null) throw new DOMException('no decoder', 'EncodingError');
        const length = seconds * this.rate;
        return { length, numberOfChannels: 2, getChannelData: (c: number) => new Float32Array(length).fill(c === 0 ? 0.5 : 0) };
      };
    });
    await screen.findByRole('button', { name: /选择文件/ });
    await act(async () => void fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'take.m4a')] } }));
  };
  const wordsBox = () => screen.findByRole('textbox', { name: '参考音频台词' }) as Promise<HTMLInputElement>;
  const addBtn = () => screen.getByRole('button', { name: /添加/ });

  it('keeps a long transcript whole', async () => {
    draw();
    await pick(2);
    const box = await wordsBox();
    const text = 'a'.repeat(600);
    // A browser cuts a paste at the field's maxLength.
    fireEvent.change(box, { target: { value: box.maxLength >= 0 ? text.slice(0, box.maxLength) : text } });
    await click(addBtn());
    await waitFor(() => expect(calls.filter(([m]) => m === 'POST').map(([, , b]) => (b as { text: string }).text)).toEqual([text]));
  });

  it('says why a clip is refused, and sends a good one as 24 kHz mono samples', async () => {
    draw();
    for (const [seconds, why] of [[1.9, /时长不足/], [30.1, /时长过长/], [null, /仅支持/]] as const) {
      await pick(seconds);
      expect((await screen.findByRole('alert')).textContent).toMatch(why);
      expect(screen.queryByRole('textbox', { name: '参考音频台词' })).toBeNull();
    }
    const gone = Object.assign(new File(['x'], 'gone.m4a'), { arrayBuffer: () => Promise.reject(new DOMException('gone', 'NotReadableError')) });
    await act(async () => void fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [gone] } }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/添加失败/);
    await pick(3);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(await wordsBox(), { target: { value: '你好' } });
    const uses = () => within(document.querySelector<HTMLElement>('[data-draft]')!).getByRole('button', { name: /^用在/ });
    await click(uses());
    await click(screen.getByRole('menuitemcheckbox', { name: '平时' }));
    expect(addBtn().getAttribute('aria-disabled') ?? String((addBtn() as HTMLButtonElement).disabled)).toBe('true');
    await click(screen.getByRole('menuitemcheckbox', { name: '生气' }));
    await click(addBtn());
    await waitFor(() => expect(calls.some(([m]) => m === 'POST')).toBe(true));
    const sent = calls.find(([m]) => m === 'POST')![2] as { pcm_base64: string; name: string; base: boolean; emotions: string[] };
    expect([sent.base, sent.emotions]).toEqual([false, ['angry']]);
    const bytes = Uint8Array.from(atob(sent.pcm_base64), (c) => c.charCodeAt(0));
    expect([sent.name, bytes.length, new DataView(bytes.buffer).getInt16(0, true)]).toEqual(['take', 144000, 8192]);
  });
});

describe('BreezeVoice clips', () => {
  it('says the words of a clip once', async () => {
    clips = [PACKAGE[0]!, MINE];
    draw();
    for (const { id, text } of [PACKAGE[0]!, MINE]) expect((await row(id)).textContent!.split(text!)).toHaveLength(2);
    expect((await row(MINE.id)).textContent).toContain('7.8 秒');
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

it('keeps 平时 on the clip chosen last when an earlier choice answers after it', async () => {
  clips = [...PACKAGE, MINE];
  draw();
  const answers: Array<() => void> = [];
  const agentd = window.agenticComplex!.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(async (method, path, body) => {
    const reply = await real(method, path, body);
    if (method === 'PUT') await new Promise<void>((go) => answers.push(go));
    return reply as never;
  });
  for (const id of ['reference-2', MINE.id]) await tick(id, '平时');
  await waitFor(() => expect(answers).toHaveLength(2));
  await act(async () => answers[1]!());
  await act(async () => {
    answers[0]!();
    await new Promise((go) => setTimeout(go, 50));
  });
  expect((await usesKey(MINE.id)).textContent).toBe('平时');
});

it('gives an emotion to one clip at a time, takes it back, and resets to what the package says', async () => {
  clips = [...PACKAGE, MINE];
  draw();
  expect((await usesKey('reference-2')).textContent).toBe('开心');
  await tick(MINE.id, '开心');
  await tick(MINE.id, '生气');
  await waitFor(async () => expect((await usesKey(MINE.id)).textContent).toBe('开心、生气'));
  expect((await usesKey('reference-2')).textContent).toBe('未使用');
  await tick(MINE.id, '开心');
  expect(puts().at(-1)).toEqual({ ...EMPTY, emotion_references: { happy: null, angry: MINE.id } });
  await click(screen.getByRole('button', { name: '恢复默认分配' }));
  expect(puts().at(-1)).toEqual({ ...EMPTY, reference_id: 'reference-1' });
  await waitFor(async () => expect((await usesKey('reference-2')).textContent).toBe('开心'));
});

describe('BreezeVoice parameters', () => {
  it('the one 恢复默认 of 高级参数 sends null for all its parameters in one save, the emotion strength kept', async () => {
    tuning = { ...EMPTY, emotion_strength: 2.2, temperature: 0.8, top_k: 20, seed: 7 };
    draw();
    await screen.findByRole('slider', { name: '情绪强度' });
    expect(screen.getAllByRole('button', { name: '恢复默认' })).toHaveLength(1);
    await click(screen.getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(puts()).toEqual([{ ...EMPTY, emotion_strength: 2.2 }]));
  });
});

describe('VoicePane mounting BreezeVoice', () => {
  const UNSET: WireVoiceTuning = { reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null };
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
    // Each preview is asked for with the emotion beside the line; 平静 sends none.
    await click(screen.getByRole('button', { name: /试听情绪/ }));
    await click(screen.getByRole('option', { name: '开心' }));
    await click(line()); // stops the line that plays
    await click(line());
    await waitFor(() => expect(previews()).toBe(3));
    expect(calls.filter(([, p]) => p === '/voice/preview').map(([, , b]) => (b as { emotion?: string }).emotion)).toEqual([undefined, undefined, 'happy']);
  });
});
